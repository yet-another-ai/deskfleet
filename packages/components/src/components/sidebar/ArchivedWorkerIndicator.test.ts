import { DOMWrapper, flushPromises, mount, type VueWrapper } from "@vue/test-utils"
import { configureClient, getClient } from "@deskfleet/client/platform"
import { remoteMachineClient } from "@deskfleet/client/remote"
import type { CentralApi, CentralEvent, Machine } from "@deskfleet/client/central"
import type { DeskfleetDesktopApi, SuperAgentApi } from "@deskfleet/client/desktop-api"
import { computeSaSummaryFromSnapshot, type SuperSnapshot } from "@deskfleet/protocol/super-agent"
import { createPinia, disposePinia, setActivePinia } from "pinia"
import { afterEach, expect, test, vi } from "vitest"
import { defineComponent, h, ref } from "vue"
import { createMemoryHistory, createRouter } from "vue-router"
import { platformClientKey } from "../../composables/usePlatformClient.ts"
import { createWorkspaceAgentSummary, workspaceAgentSummaryKey } from "../../composables/useWorkspaceAgentSummary.ts"
import { i18n } from "../../i18n/index.ts"
import { useWorkspaceAgentMode } from "../../services/workspace-agent-navigation.ts"
import { computeMachineSidebarSummary, resolveSessionIndicator, summarizeUnopenedCentralSession } from "../../services/workspace-agent-sidebar.ts"
import { useAgentSessionsStore } from "../../stores/agent-sessions.ts"
import { useFleetStore } from "../../stores/fleet.ts"
import { agentSnapshot } from "../../test/agent.ts"
import { catalogFixture } from "../../test/catalog.ts"
import WorkspaceAgentView from "../../views/WorkspaceAgentView.vue"
import MachineSection from "./MachineSection.vue"
import SidebarSessionRow from "./SidebarSessionRow.vue"

const originalClient = getClient()
const wrappers: VueWrapper[] = []
let activePinia: ReturnType<typeof createPinia> | undefined

function createTestRouter() {
  return createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: "/", name: "new-session", component: { template: "<div />" } },
      { path: "/projects/new", name: "new-project", component: { template: "<div />" } },
      { path: "/sessions/:sessionId", name: "session", component: { template: "<div />" } },
      { path: "/terminals/:terminalId", name: "terminal", component: { template: "<div />" } },
      { path: "/machines/:machineId/control", name: "machine-control", component: { template: "<div />" } },
      { path: "/workspaces/:workspaceId/agent", name: "workspace-agent", component: { template: "<div />" } },
    ],
  })
}

afterEach(async () => {
  for (const wrapper of wrappers.splice(0)) wrapper.unmount()
  if (activePinia) {
    disposePinia(activePinia)
    activePinia = undefined
  }
  configureClient(originalClient)
  useWorkspaceAgentMode().value = false
  window.localStorage.clear()
  i18n.global.locale.value = "en-US"
  vi.restoreAllMocks()
  await flushPromises()
})

test("archiving a busy unopened Worker via project ticket archive updates sidebar record and stops Worker and collapsed project spinners", async () => {
  activePinia = createPinia()
  setActivePinia(activePinia)
  useWorkspaceAgentMode().value = true

  const workerId = "worker-1"
  const workspaceId = "ws-1"
  const ticketId = "ticket-1"

  let historyList = [{
    ...agentSnapshot().session,
    id: workerId,
    workspaceId,
    title: "Worker One",
    context: "directory" as const,
    archiveState: "active" as "active" | "archiving" | "archived",
    lastEventSeq: "10",
    working: "working" as const,
  }]

  const saSnapshot = ref<SuperSnapshot>({
    workspaceId,
    provider: "codex",
    supportsTicketArchive: true,
    tickets: [{
      id: ticketId,
      title: "Fix sidebar bug",
      scope: "Fix sidebar bug",
      summary: "",
      status: "working",
      provider: "codex",
      sessionId: workerId,
      workerContext: "directory",
      updatedAt: "now",
    }],
    messages: [{
      id: "msg-1",
      role: "user",
      text: "Fix sidebar bug",
      createdAt: "2026-11-27T10:00:00.000Z",
      state: "assigned",
      ticketId,
      sessionId: workerId,
    }],
  })

  let finishArchive!: () => void
  const archiveDone = new Promise<void>(resolve => { finishArchive = resolve })
  let archiveStarted!: () => void
  const archiveBegan = new Promise<void>(resolve => { archiveStarted = resolve })

  const saApi: SuperAgentApi = {
    snapshot: vi.fn(async () => saSnapshot.value),
    summary: vi.fn(async () => ({
      workspaces: [computeSaSummaryFromSnapshot(saSnapshot.value)],
      generatedAt: "2026-11-27T10:00:05.000Z",
    })),
    archiveTicket: vi.fn(async ({ ticketId: targetTicketId, archived }) => {
      // Simulate mid-archive sync seeing "archiving" while worker summary is still busy.
      historyList = [{ ...historyList[0]!, archiveState: "archiving", lastEventSeq: "11", working: "working" }]
      await useAgentSessionsStore(activePinia).refresh()
      archiveStarted()
      await archiveDone

      saSnapshot.value = {
        ...saSnapshot.value,
        tickets: saSnapshot.value.tickets.map(ticket => ticket.id === targetTicketId
          ? { ...ticket, status: undefined, archiveState: archived ? "archived" : undefined }
          : ticket),
        sessionArchiveStates: {
          [workerId]: { archiveState: archived ? "archived" : "active", lastEventSeq: "12" },
        },
      }
      return saSnapshot.value
    }),
    send: vi.fn(),
    correct: vi.fn(),
    settings: vi.fn(),
  }

  const client: DeskfleetDesktopApi = {
    ...originalClient,
    platform: "darwin",
    superAgent: saApi,
    agent: {
      ...originalClient.agent,
      history: {
        available: () => true,
        list: vi.fn(async () => historyList.map(item => ({ ...item }))),
        snapshot: vi.fn(async () => agentSnapshot()),
        events: vi.fn(async () => []),
      },
    },
  }
  configureClient(client)

  const summaryStore = createWorkspaceAgentSummary({ host: client })
  const router = createTestRouter()
  await router.push({ name: "workspace-agent", params: { workspaceId } })

  const fleet = useFleetStore(activePinia)
  const agents = useAgentSessionsStore(activePinia)
  fleet.localDesktopTarget = { id: "local-daemon", name: "Studio Mac", online: true, desktop: false }
  fleet.catalog = {
    ...catalogFixture(),
    machineId: "local-daemon",
    machineName: "Studio Mac",
    workspaces: [{
      id: workspaceId,
      name: "Project Alpha",
      worktrees: [{ id: "wt-main", workspaceId, directories: [{ path: "/code/alpha" }] }],
    }],
    sessions: [],
    sessionIds: [workerId],
  }
  await agents.refresh()
  expect(agents.views[workerId]).toBeUndefined()
  expect(agents.isWorking(workerId)).toBe("working")

  const Host = defineComponent({
    setup() {
      return () => h("div", [
        h(MachineSection, { machine: fleet.machines[0]! }),
        h(WorkspaceAgentView, { api: saApi, workspaceId }),
      ])
    },
  })

  const wrapper = mount(Host, {
    attachTo: document.body,
    global: {
      plugins: [activePinia, router, i18n],
      provide: {
        [platformClientKey as symbol]: client,
        [workspaceAgentSummaryKey as symbol]: summaryStore,
      },
      stubs: {
        PaneHeader: { template: '<header><slot /><slot name="actions" /></header>' },
        AgentMarkdown: { props: ["text"], template: "<span>{{ text }}</span>" },
      },
    },
  })
  wrappers.push(wrapper)
  await flushPromises()

  // Precondition: collapsed project row spins, and expanded Worker row spins, with no detail snapshot opened.
  const projectRow = () => wrapper.get(`[data-project-workspace="${workspaceId}"]`)
  const toggleWorkers = () => projectRow().get('button[aria-label="Sessions in Project Alpha"]')
  expect(toggleWorkers().attributes("aria-expanded")).toBe("false")
  expect(projectRow().get("[data-open-project] [data-session-working]").attributes("data-session-working")).toBe("working")

  await toggleWorkers().trigger("click")
  await flushPromises()
  expect(projectRow().get(`a[href^="/sessions/${workerId}"] [data-session-working]`).attributes("data-session-working")).toBe("working")
  await toggleWorkers().trigger("click")
  await flushPromises()
  expect(toggleWorkers().attributes("aria-expanded")).toBe("false")

  // Execute existing archive success flow from WorkspaceAgentView without opening Worker detail.
  const page = new DOMWrapper(document.body)
  await wrapper.get("header button").trigger("click")
  await flushPromises()
  const panelId = wrapper.get("header button").attributes("aria-controls")!
  const panel = new DOMWrapper(document.getElementById(panelId)!)
  await panel.get(`button[aria-label="${i18n.global.t("superAgent.archiveTicket")} · Fix sidebar bug"]`).trigger("click")
  await flushPromises()
  const dialog = page.get('[role="dialog"]')
  const confirming = dialog.findAll("button").at(-1)!.trigger("click")
  await archiveBegan
  await flushPromises()

  // While archiving is still in flight, progress indicator remains visible on both collapsed project and Worker row.
  expect(agents.sessions[workerId]?.archiveState).toBe("archiving")
  expect(projectRow().get("[data-open-project] [data-session-working]").attributes("data-session-working")).toBe("archiving")
  await toggleWorkers().trigger("click")
  await flushPromises()
  expect(projectRow().get(`a[href^="/sessions/${workerId}"] [data-session-working]`).attributes("data-session-working")).toBe("archiving")
  await toggleWorkers().trigger("click")
  await flushPromises()

  finishArchive()
  await confirming
  await flushPromises()

  expect(saApi.archiveTicket).toHaveBeenCalledOnce()
  expect(agents.views[workerId]).toBeUndefined()

  // 1. Sidebar record for the same Worker ID must now be "archived".
  expect(agents.sessions[workerId]?.archiveState).toBe("archived")
  expect(fleet.findSession(workerId)?.session.archiveState).toBe("archived")

  // 2. Worker row must stop spinning.
  await toggleWorkers().trigger("click")
  await flushPromises()
  expect(projectRow().find(`a[href^="/sessions/${workerId}"] [data-session-working]`).exists()).toBe(false)
  expect(agents.isWorking(workerId)).toBe(false)

  // 3. Collapsed project row must stop spinning when no other active session exists.
  await toggleWorkers().trigger("click")
  await flushPromises()
  expect(toggleWorkers().attributes("aria-expanded")).toBe("false")
  expect(projectRow().find("[data-open-project] [data-session-working]").exists()).toBe(false)

  // A delayed pre-archive list refresh at the old sequence cannot revert the confirmed archive state.
  await agents.refresh()
  await flushPromises()
  expect(agents.sessions[workerId]?.archiveState).toBe("archived")
  expect(agents.isWorking(workerId)).toBe(false)
  expect(projectRow().find("[data-open-project] [data-session-working]").exists()).toBe(false)
})

test("archiving one Worker keeps collapsed project spinning while a sibling Worker is still running and keeps the archived Worker idle", async () => {
  activePinia = createPinia()
  setActivePinia(activePinia)
  useWorkspaceAgentMode().value = true

  const archivedWorkerId = "worker-archived"
  const runningWorkerId = "worker-running"
  const workspaceId = "ws-1"

  let historyList = [
    {
      ...agentSnapshot().session,
      id: archivedWorkerId,
      workspaceId,
      title: "Archived Worker",
      context: "directory" as const,
      archiveState: "active" as "active" | "archiving" | "archived",
      lastEventSeq: "10",
      working: "working" as const,
    },
    {
      ...agentSnapshot().session,
      id: runningWorkerId,
      workspaceId,
      title: "Running Worker",
      context: "directory" as const,
      archiveState: "active" as const,
      lastEventSeq: "20",
      working: "working" as const,
    },
  ]

  const saSnapshot = ref<SuperSnapshot>({
    workspaceId,
    provider: "codex",
    supportsTicketArchive: true,
    tickets: [
      {
        id: "ticket-1",
        title: "First task",
        scope: "First task",
        summary: "",
        status: "working",
        provider: "codex",
        sessionId: archivedWorkerId,
        workerContext: "directory",
        updatedAt: "now",
      },
      {
        id: "ticket-2",
        title: "Second task",
        scope: "Second task",
        summary: "",
        status: "working",
        provider: "codex",
        sessionId: runningWorkerId,
        workerContext: "directory",
        updatedAt: "now",
      },
    ],
    messages: [],
  })

  const saApi: SuperAgentApi = {
    snapshot: vi.fn(async () => saSnapshot.value),
    summary: vi.fn(async () => ({
      workspaces: [computeSaSummaryFromSnapshot(saSnapshot.value)],
      generatedAt: "2026-11-27T10:00:05.000Z",
    })),
    archiveTicket: vi.fn(async ({ ticketId: targetTicketId, archived }) => {
      historyList = [
        { ...historyList[0]!, archiveState: "archiving", lastEventSeq: "11", working: "working" },
        historyList[1]!,
      ]
      await useAgentSessionsStore(activePinia).refresh()
      saSnapshot.value = {
        ...saSnapshot.value,
        tickets: saSnapshot.value.tickets.map(ticket => ticket.id === targetTicketId
          ? { ...ticket, status: undefined, archiveState: archived ? "archived" : undefined }
          : ticket),
        sessionArchiveStates: {
          [archivedWorkerId]: { archiveState: archived ? "archived" : "active", lastEventSeq: "12" },
          [runningWorkerId]: { archiveState: "active", lastEventSeq: "10" },
        },
      }
      return saSnapshot.value
    }),
    send: vi.fn(),
    correct: vi.fn(),
    settings: vi.fn(),
  }

  const client: DeskfleetDesktopApi = {
    ...originalClient,
    platform: "darwin",
    superAgent: saApi,
    agent: {
      ...originalClient.agent,
      history: {
        available: () => true,
        list: vi.fn(async () => historyList.map(item => ({ ...item }))),
        snapshot: vi.fn(async () => agentSnapshot()),
        events: vi.fn(async () => []),
      },
    },
  }
  configureClient(client)

  const summaryStore = createWorkspaceAgentSummary({ host: client })
  const router = createTestRouter()
  await router.push({ name: "workspace-agent", params: { workspaceId } })

  const fleet = useFleetStore(activePinia)
  const agents = useAgentSessionsStore(activePinia)
  fleet.localDesktopTarget = { id: "local-daemon", name: "Studio Mac", online: true, desktop: false }
  fleet.catalog = {
    ...catalogFixture(),
    machineId: "local-daemon",
    machineName: "Studio Mac",
    workspaces: [{
      id: workspaceId,
      name: "Project Alpha",
      worktrees: [{ id: "wt-main", workspaceId, directories: [{ path: "/code/alpha" }] }],
    }],
    sessions: [],
    sessionIds: [archivedWorkerId, runningWorkerId],
  }
  await agents.refresh()

  const Host = defineComponent({
    setup() {
      return () => h("div", [
        h(MachineSection, { machine: fleet.machines[0]! }),
        h(WorkspaceAgentView, { api: saApi, workspaceId }),
      ])
    },
  })

  const wrapper = mount(Host, {
    attachTo: document.body,
    global: {
      plugins: [activePinia, router, i18n],
      provide: {
        [platformClientKey as symbol]: client,
        [workspaceAgentSummaryKey as symbol]: summaryStore,
      },
      stubs: {
        PaneHeader: { template: '<header><slot /><slot name="actions" /></header>' },
        AgentMarkdown: { props: ["text"], template: "<span>{{ text }}</span>" },
      },
    },
  })
  wrappers.push(wrapper)
  await flushPromises()

  // Archive only the first Worker without opening either detail view.
  const page = new DOMWrapper(document.body)
  await wrapper.get("header button").trigger("click")
  await flushPromises()
  const panelId = wrapper.get("header button").attributes("aria-controls")!
  const panel = new DOMWrapper(document.getElementById(panelId)!)
  await panel.get(`button[aria-label="${i18n.global.t("superAgent.archiveTicket")} · First task"]`).trigger("click")
  await flushPromises()
  await page.get('[role="dialog"]').findAll("button").at(-1)!.trigger("click")
  await flushPromises()

  expect(agents.views[archivedWorkerId]).toBeUndefined()
  expect(agents.views[runningWorkerId]).toBeUndefined()
  expect(agents.sessions[archivedWorkerId]?.archiveState).toBe("archived")
  expect(agents.sessions[runningWorkerId]?.archiveState).toBe("active")

  // Collapsed project row continues spinning because sibling Worker is still running.
  const projectRow = () => wrapper.get(`[data-project-workspace="${workspaceId}"]`)
  const toggleWorkers = () => projectRow().get('button[aria-label="Sessions in Project Alpha"]')
  expect(toggleWorkers().attributes("aria-expanded")).toBe("false")
  expect(projectRow().get("[data-open-project] [data-session-working]").attributes("data-session-working")).toBe("working")

  // Expanded project shows only the running sibling spinning; archived Worker is idle.
  await toggleWorkers().trigger("click")
  await flushPromises()
  expect(projectRow().get(`a[href^="/sessions/${runningWorkerId}"] [data-session-working]`).attributes("data-session-working")).toBe("working")
  expect(projectRow().find(`a[href^="/sessions/${archivedWorkerId}"] [data-session-working]`).exists()).toBe(false)
  expect(agents.isWorking(archivedWorkerId)).toBe(false)
  expect(agents.isWorking(runningWorkerId)).toBe("working")

  // Direct SidebarSessionRow rendering of the archived Worker record also stays idle.
  const archivedRow = mount(SidebarSessionRow, {
    props: {
      machineId: "local-daemon",
      session: fleet.findSession(archivedWorkerId)!.session,
      online: true,
      depth: 1,
      to: { name: "session", params: { sessionId: archivedWorkerId } },
    },
    global: {
      plugins: [activePinia, router, i18n],
      provide: { [platformClientKey as symbol]: client },
    },
  })
  wrappers.push(archivedRow)
  expect(archivedRow.find("[data-session-working]").exists()).toBe(false)
})

test("archiving a busy unopened Worker via sidebar context menu updates sidebar record and stops Worker and collapsed project spinners", async () => {
  activePinia = createPinia()
  setActivePinia(activePinia)
  useWorkspaceAgentMode().value = true

  const workerId = "worker-2"
  const workspaceId = "ws-1"

  const archivedSnapshot = agentSnapshot()
  archivedSnapshot.session = {
    ...archivedSnapshot.session,
    id: workerId,
    workspaceId,
    title: "Worker Two",
    context: "directory",
    archiveState: "archived",
    lastEventSeq: "12",
  }
  archivedSnapshot.turns = [{
    id: "turn-1",
    sessionId: workerId,
    initialInputId: "in-1",
    dispatchCommandId: "cmd-1",
    runGeneration: 1,
    state: "cancelled",
    startedAt: "now",
    endedAt: "now",
  }]

  const client: DeskfleetDesktopApi = {
    ...originalClient,
    platform: "darwin",
    superAgent: {
      snapshot: vi.fn(),
      summary: vi.fn(async () => ({ workspaces: [], generatedAt: "2026-11-27T10:00:05.000Z" })),
      send: vi.fn(),
      correct: vi.fn(),
      settings: vi.fn(),
    },
    agent: {
      ...originalClient.agent,
      control: vi.fn(async (method: string) => {
        if (method === "_deskfleet/session/archive") return archivedSnapshot
        return undefined
      }) as DeskfleetDesktopApi["agent"]["control"],
      history: {
        available: () => true,
        list: vi.fn(async () => [{
          ...agentSnapshot().session,
          id: workerId,
          workspaceId,
          title: "Worker Two",
          context: "directory" as const,
          archiveState: "active" as const,
          lastEventSeq: "10",
          working: "working" as const,
        }]),
        snapshot: vi.fn(async () => agentSnapshot()),
        events: vi.fn(async () => []),
      },
    },
  }
  configureClient(client)

  const summaryStore = createWorkspaceAgentSummary({ host: client })
  const router = createTestRouter()
  await router.push({ name: "workspace-agent", params: { workspaceId } })

  const fleet = useFleetStore(activePinia)
  const agents = useAgentSessionsStore(activePinia)
  fleet.localDesktopTarget = { id: "local-daemon", name: "Studio Mac", online: true, desktop: false }
  fleet.catalog = {
    ...catalogFixture(),
    machineId: "local-daemon",
    machineName: "Studio Mac",
    workspaces: [{
      id: workspaceId,
      name: "Project Alpha",
      worktrees: [{ id: "wt-main", workspaceId, directories: [{ path: "/code/alpha" }] }],
    }],
    sessions: [],
    sessionIds: [workerId],
  }
  await agents.refresh()
  expect(agents.views[workerId]).toBeUndefined()
  expect(agents.isWorking(workerId)).toBe("working")

  const Host = defineComponent({
    setup() {
      return () => h(MachineSection, { machine: fleet.machines[0]! })
    },
  })

  const wrapper = mount(Host, {
    attachTo: document.body,
    global: {
      plugins: [activePinia, router, i18n],
      provide: {
        [platformClientKey as symbol]: client,
        [workspaceAgentSummaryKey as symbol]: summaryStore,
      },
    },
  })
  wrappers.push(wrapper)
  await flushPromises()

  const projectRow = () => wrapper.get(`[data-project-workspace="${workspaceId}"]`)
  const toggleWorkers = () => projectRow().get('button[aria-label="Sessions in Project Alpha"]')
  expect(projectRow().get("[data-open-project] [data-session-working]").attributes("data-session-working")).toBe("working")

  await toggleWorkers().trigger("click")
  await flushPromises()
  expect(projectRow().get(`a[href^="/sessions/${workerId}"] [data-session-working]`).attributes("data-session-working")).toBe("working")

  await projectRow().get('button[aria-label="Archive session"]').trigger("click")
  await flushPromises()
  const page = new DOMWrapper(document.body)
  await page.get('[role="dialog"] .ui-button-primary').trigger("click")
  await flushPromises()

  expect(agents.sessions[workerId]?.archiveState).toBe("archived")
  expect(fleet.findSession(workerId)?.session.archiveState).toBe("archived")
  expect(projectRow().find(`a[href^="/sessions/${workerId}"] [data-session-working]`).exists()).toBe(false)
  expect(agents.isWorking(workerId)).toBe(false)

  await toggleWorkers().trigger("click")
  await flushPromises()
  expect(projectRow().find("[data-open-project] [data-session-working]").exists()).toBe(false)
})

test("shared session indicator rule preserves archiving progress, silences archived sessions, and delegates active states", () => {
  const alwaysBusy = vi.fn(() => "working" as const)
  expect(resolveSessionIndicator({ id: "s1", archiveState: "archiving" }, alwaysBusy)).toBe("archiving")
  expect(resolveSessionIndicator({ id: "s2", archiveState: "archived" }, alwaysBusy)).toBe(false)
  expect(alwaysBusy).not.toHaveBeenCalled()
  expect(resolveSessionIndicator({ id: "s3", archiveState: "active" }, alwaysBusy)).toBe("working")
  expect(alwaysBusy).toHaveBeenCalledExactlyOnceWith("s3")

  const centralSummary = summarizeUnopenedCentralSession({
    session: { ...agentSnapshot().session, id: "s4", archiveState: "archived" },
    turns: [{ id: "t1", state: "running" }],
    permissions: [],
    elicitations: [],
  })
  expect(centralSummary.working).toBe(false)
})

test("restart recovery reconciles stale active/busy Central summary against authoritative daemon archive state without opening detail", async () => {
  for (const order of ["history-first", "summary-first"] as const) {
    activePinia = createPinia()
    setActivePinia(activePinia)
    useWorkspaceAgentMode().value = true

    const archivedId = "85"
    const siblingId = "114"
    const workspaceId = "7"

    let centralList = [
      {
        ...agentSnapshot().session,
        id: archivedId,
        workspaceId,
        title: "「撤回」与「停止」的区别与源码对比：",
        context: "directory" as const,
        archiveState: "active" as const,
        lastEventSeq: "150",
        working: "working" as const,
      },
      {
        ...agentSnapshot().session,
        id: siblingId,
        workspaceId,
        title: "Active sibling worker",
        context: "worktree" as const,
        archiveState: "active" as const,
        lastEventSeq: "982",
        working: "working" as const,
      },
    ]

    let resolveList!: () => void
    const listGate = new Promise<void>(resolve => { resolveList = resolve })
    let resolveSummary!: () => void
    const summaryGate = new Promise<void>(resolve => { resolveSummary = resolve })

    const saApi: SuperAgentApi = {
      snapshot: vi.fn(),
      summary: vi.fn(async () => {
        if (order === "history-first") await summaryGate
        return {
          workspaces: [{
            workspaceId,
            unread: false,
            working: false as const,
            saActive: false,
            activeDelegatedSessionIds: [],
            delegatedCompletedSeqs: {},
          }],
          sessionArchiveStates: {
            [archivedId]: { archiveState: "archived" as const, lastEventSeq: "494" },
            [siblingId]: { archiveState: "active" as const, lastEventSeq: "982" },
          },
          generatedAt: "2026-12-01T09:00:00.000Z",
        }
      }),
      send: vi.fn(),
      correct: vi.fn(),
      settings: vi.fn(),
    }

    const client: DeskfleetDesktopApi = {
      ...originalClient,
      platform: "darwin",
      target: { id: "72", local: true },
      superAgent: saApi,
      agent: {
        ...originalClient.agent,
        control: vi.fn(async (method: string) => {
          if (method === "_deskfleet/session/list") {
            return [
              { ...agentSnapshot().session, id: archivedId, workspaceId, title: "「撤回」与「停止」的区别与源码对比：", context: "directory", archiveState: "archived", lastEventSeq: "494" },
              { ...agentSnapshot().session, id: siblingId, workspaceId, title: "Active sibling worker", context: "worktree", archiveState: "active", lastEventSeq: "982" },
            ]
          }
          return undefined
        }) as DeskfleetDesktopApi["agent"]["control"],
        history: {
          available: () => true,
          list: vi.fn(async () => {
            if (order === "summary-first") await listGate
            return centralList.map(item => ({ ...item }))
          }),
          snapshot: vi.fn(async () => agentSnapshot()),
          events: vi.fn(async () => []),
        },
      },
    }
    configureClient(client)

    const summaryStore = createWorkspaceAgentSummary({ host: client })
    const router = createTestRouter()
    await router.push({ name: "new-session" })

    const fleet = useFleetStore(activePinia)
    const agents = useAgentSessionsStore(activePinia)
    fleet.localDesktopTarget = { id: "72", name: "Studio Mac", online: true, desktop: false }
    fleet.catalog = {
      ...catalogFixture(),
      machineId: "72",
      machineName: "Studio Mac",
      workspaces: [{
        id: workspaceId,
        name: "deskfleet-app",
        worktrees: [
          { id: "wt-main", workspaceId, directories: [{ path: "/code/deskfleet-app" }] },
          { id: "wt-85", workspaceId, sessionId: archivedId, directories: [{ path: "/code/deskfleet-app" }] },
          { id: "wt-114", workspaceId, sessionId: siblingId, directories: [{ path: "/code/deskfleet-app/wt-114" }] },
        ],
      }],
      sessions: [],
      sessionIds: [archivedId, siblingId],
    }

    const Host = defineComponent({
      setup() {
        return () => h(MachineSection, { machine: fleet.machines[0]! })
      },
    })

    const initialRefresh = agents.refresh()
    if (order === "history-first") await initialRefresh

    const wrapper = mount(Host, {
      attachTo: document.body,
      global: {
        plugins: [activePinia, router, i18n],
        provide: {
          [platformClientKey as symbol]: client,
          [workspaceAgentSummaryKey as symbol]: summaryStore,
        },
      },
    })
    wrappers.push(wrapper)
    await flushPromises()

    const projectRow = () => wrapper.get(`[data-project-workspace="${workspaceId}"]`)
    const toggleWorkers = () => projectRow().get('button[aria-label="Sessions in deskfleet-app"]')

    if (order === "history-first") {
      // First-render assertions BEFORE summaryGate resolves: archived 85 must never flash or spin,
      // while genuinely active sibling 114 keeps spinning on first render.
      expect(agents.views[archivedId]).toBeUndefined()
      expect(agents.sessions[archivedId]?.archiveState).toBe("archived")
      expect(agents.isWorking(archivedId)).toBe(false)
      expect(agents.sessions[siblingId]?.archiveState).toBe("active")
      expect(agents.isWorking(siblingId)).toBe("working")
      expect(projectRow().get("[data-open-project] [data-session-working]").attributes("data-session-working")).toBe("working")
      await toggleWorkers().trigger("click")
      await flushPromises()
      expect(projectRow().find(`a[href^="/sessions/${archivedId}"]`).exists()).toBe(false)
      expect(projectRow().get(`a[href^="/sessions/${siblingId}"] [data-session-working]`).attributes("data-session-working")).toBe("working")
      await toggleWorkers().trigger("click")
      await flushPromises()

      resolveSummary()
      await flushPromises()
    } else {
      resolveList()
      await initialRefresh
      await flushPromises()
    }

    // Never opened detail for either Worker.
    expect(agents.views[archivedId]).toBeUndefined()
    expect(agents.views[siblingId]).toBeUndefined()

    // Authoritative daemon archive state overrides Central's stale active/busy summary.
    expect(agents.sessions[archivedId]?.archiveState).toBe("archived")
    expect(agents.isWorking(archivedId)).toBe(false)
    expect(agents.sessions[siblingId]?.archiveState).toBe("active")
    expect(agents.isWorking(siblingId)).toBe("working")

    // Sibling Worker is still running, so collapsed project keeps spinning.
    expect(projectRow().get("[data-open-project] [data-session-working]").attributes("data-session-working")).toBe("working")
    await toggleWorkers().trigger("click")
    await flushPromises()
    expect(projectRow().find(`a[href^="/sessions/${archivedId}"]`).exists()).toBe(false)
    expect(projectRow().get(`a[href^="/sessions/${siblingId}"] [data-session-working]`).attributes("data-session-working")).toBe("working")

    // Intermediate stale Central refresh (advancing 150 -> 200, still < 494) cannot resurrect archived session 85.
    centralList = [
      { ...centralList[0]!, lastEventSeq: "200", archiveState: "active", working: "working" },
      { ...centralList[1]!, lastEventSeq: "983", working: false as unknown as "working" },
    ]
    await agents.refresh()
    await flushPromises()
    expect(agents.sessions[archivedId]?.archiveState).toBe("archived")
    expect(agents.isWorking(archivedId)).toBe(false)
    expect(agents.isWorking(siblingId)).toBe(false)

    await toggleWorkers().trigger("click")
    await flushPromises()
    expect(projectRow().find("[data-open-project] [data-session-working]").exists()).toBe(false)

    wrapper.unmount()
    wrappers.pop()
    disposePinia(activePinia)
    activePinia = undefined
  }
})

test("unopened machine summary reconciles stale Central sessions against daemon sessionArchiveStates while preserving archiving progress", () => {
  const archivedFromCentral = summarizeUnopenedCentralSession({
    session: { ...agentSnapshot().session, id: "85", workspaceId: "7", archiveState: "active", lastEventSeq: "150" },
    turns: [{ id: "t1", state: "running" }],
    permissions: [],
    elicitations: [],
  })
  const archivingFromCentral = summarizeUnopenedCentralSession({
    session: { ...agentSnapshot().session, id: "86", workspaceId: "7", archiveState: "active", lastEventSeq: "100" },
    turns: [{ id: "t2", state: "running" }],
    permissions: [],
    elicitations: [],
  })

  const onlyArchived = computeMachineSidebarSummary({
    online: true,
    unopened: true,
    filter: "all",
    hiddenWorkspaceIds: new Set(),
    defaultSessions: [],
    workspaces: [],
    unassignedSessions: [],
    sessionIndicator: () => false,
    saSummary: {
      status: "ready",
      workspaces: {},
      unopenedSessions: [archivedFromCentral],
      sessionArchiveStates: {
        "85": { archiveState: "archived", lastEventSeq: "494" },
      },
    },
  })
  expect(onlyArchived.machineWorking).toBe(false)
  expect(onlyArchived.counts.working).toBe(0)

  const withArchiving = computeMachineSidebarSummary({
    online: true,
    unopened: true,
    filter: "all",
    hiddenWorkspaceIds: new Set(),
    defaultSessions: [],
    workspaces: [],
    unassignedSessions: [],
    sessionIndicator: () => false,
    saSummary: {
      status: "ready",
      workspaces: {},
      unopenedSessions: [archivedFromCentral, archivingFromCentral],
      sessionArchiveStates: {
        "85": { archiveState: "archived", lastEventSeq: "494" },
        "86": { archiveState: "archiving", lastEventSeq: "110" },
      },
    },
  })
  expect(withArchiving.machineWorking).toBe("archiving")
  expect(withArchiving.counts.working).toBe(1)

  // Worker restored from archiving@492 to active@500 clears stale archiving indicator on unopened machine.
  const staleArchivingFromCentral = summarizeUnopenedCentralSession({
    session: { ...agentSnapshot().session, id: "85", workspaceId: "7", archiveState: "archiving", lastEventSeq: "492" },
    turns: [],
    permissions: [],
    elicitations: [],
  })
  const genuinelyArchivingFromCentral = summarizeUnopenedCentralSession({
    session: { ...agentSnapshot().session, id: "87", workspaceId: "7", archiveState: "archiving", lastEventSeq: "492" },
    turns: [],
    permissions: [],
    elicitations: [],
  })
  const restoredOnly = computeMachineSidebarSummary({
    online: true,
    unopened: true,
    filter: "all",
    hiddenWorkspaceIds: new Set(),
    defaultSessions: [],
    workspaces: [],
    unassignedSessions: [],
    sessionIndicator: () => false,
    saSummary: {
      status: "ready",
      workspaces: {},
      unopenedSessions: [staleArchivingFromCentral],
      sessionArchiveStates: {
        "85": { archiveState: "active", lastEventSeq: "500" },
      },
    },
  })
  expect(restoredOnly.machineWorking).toBe(false)
  expect(restoredOnly.counts.working).toBe(0)
  expect(restoredOnly.workerWorkingById.get("85")).toBe(false)

  const restoredWithGenuineArchiving = computeMachineSidebarSummary({
    online: true,
    unopened: true,
    filter: "all",
    hiddenWorkspaceIds: new Set(),
    defaultSessions: [],
    workspaces: [],
    unassignedSessions: [],
    sessionIndicator: () => false,
    saSummary: {
      status: "ready",
      workspaces: {},
      unopenedSessions: [staleArchivingFromCentral, genuinelyArchivingFromCentral],
      sessionArchiveStates: {
        "85": { archiveState: "active", lastEventSeq: "500" },
        "87": { archiveState: "archiving", lastEventSeq: "492" },
      },
    },
  })
  expect(restoredWithGenuineArchiving.machineWorking).toBe("archiving")
  expect(restoredWithGenuineArchiving.counts.working).toBe(1)
  expect(restoredWithGenuineArchiving.workerWorkingById.get("85")).toBe(false)
  expect(restoredWithGenuineArchiving.workerWorkingById.get("87")).toBe("archiving")
})

test("older daemon fallback: WorkspaceAgentView snapshot reconciles already-archived tickets on first load without opening detail", async () => {
  activePinia = createPinia()
  setActivePinia(activePinia)
  useWorkspaceAgentMode().value = true

  const archivedId = "85"
  const workspaceId = "7"

  const saApi: SuperAgentApi = {
    snapshot: vi.fn(async () => ({
      workspaceId,
      provider: "codex",
      supportsTicketArchive: true,
      tickets: [{
        id: "ticket-85",
        title: "「撤回」与「停止」",
        scope: "Check",
        summary: "Done",
        provider: "codex",
        sessionId: archivedId,
        archiveState: "archived" as const,
        workerContext: "directory" as const,
        updatedAt: "2026-11-27T17:34:19.999Z",
      }],
      messages: [],
    })),
    summary: vi.fn(async () => ({
      workspaces: [{
        workspaceId,
        unread: false,
        working: false as const,
        saActive: false,
        activeDelegatedSessionIds: [],
        delegatedCompletedSeqs: {},
      }],
      generatedAt: "2026-12-01T09:00:00.000Z",
    })),
    send: vi.fn(),
    correct: vi.fn(),
    settings: vi.fn(),
  }

  let controlListAttempts = 0
  const client: DeskfleetDesktopApi = {
    ...originalClient,
    platform: "darwin",
    target: { id: "72", local: true },
    superAgent: saApi,
    agent: {
      ...originalClient.agent,
      control: vi.fn(async (method: string) => {
        if (method === "_deskfleet/session/list") {
          controlListAttempts++
          // Simulate initial cold refresh missing control RPC; WorkspaceAgentView snapshot triggers authoritative reconciliation.
          if (controlListAttempts === 1) throw new Error("transient rpc timeout")
          return [{
            ...agentSnapshot().session,
            id: archivedId,
            workspaceId,
            title: "「撤回」与「停止」的区别与源码对比：",
            context: "directory" as const,
            archiveState: "archived" as const,
            lastEventSeq: "494",
          }]
        }
        return undefined
      }) as DeskfleetDesktopApi["agent"]["control"],
      history: {
        available: () => true,
        list: vi.fn(async () => [{
          ...agentSnapshot().session,
          id: archivedId,
          workspaceId,
          title: "「撤回」与「停止」的区别与源码对比：",
          context: "directory" as const,
          archiveState: "active" as const,
          lastEventSeq: "150",
          working: "working" as const,
        }]),
        snapshot: vi.fn(async () => agentSnapshot()),
        events: vi.fn(async () => []),
      },
    },
  }
  configureClient(client)

  const summaryStore = createWorkspaceAgentSummary({ host: client })
  const router = createTestRouter()
  await router.push({ name: "workspace-agent", params: { workspaceId } })

  const fleet = useFleetStore(activePinia)
  const agents = useAgentSessionsStore(activePinia)
  fleet.localDesktopTarget = { id: "72", name: "Studio Mac", online: true, desktop: false }
  fleet.catalog = {
    ...catalogFixture(),
    machineId: "72",
    machineName: "Studio Mac",
    workspaces: [{
      id: workspaceId,
      name: "deskfleet-app",
      worktrees: [{ id: "wt-main", workspaceId, directories: [{ path: "/code/deskfleet-app" }] }],
    }],
    sessions: [],
    sessionIds: [archivedId],
  }
  await agents.refresh()
  expect(agents.sessions[archivedId]?.archiveState).toBe("active")
  expect(agents.isWorking(archivedId)).toBe("working")

  const Host = defineComponent({
    setup() {
      return () => h("div", [
        h(MachineSection, { machine: fleet.machines[0]! }),
        h(WorkspaceAgentView, { api: saApi, workspaceId }),
      ])
    },
  })

  const wrapper = mount(Host, {
    attachTo: document.body,
    global: {
      plugins: [activePinia, router, i18n],
      provide: {
        [platformClientKey as symbol]: client,
        [workspaceAgentSummaryKey as symbol]: summaryStore,
      },
      stubs: {
        PaneHeader: { template: '<header><slot /><slot name="actions" /></header>' },
        AgentMarkdown: { props: ["text"], template: "<span>{{ text }}</span>" },
      },
    },
  })
  wrappers.push(wrapper)
  await flushPromises()

  expect(agents.views[archivedId]).toBeUndefined()
  expect(agents.sessions[archivedId]?.archiveState).toBe("archived")
  expect(agents.isWorking(archivedId)).toBe(false)
  expect(wrapper.get(`[data-project-workspace="${workspaceId}"]`).find("[data-open-project] [data-session-working]").exists()).toBe(false)
})

test("stale daemon archive hints cannot regress newer session state, and active summary/snapshot sequence priority stays intact", async () => {
  activePinia = createPinia()
  setActivePinia(activePinia)

  const client: DeskfleetDesktopApi = {
    ...originalClient,
    platform: "darwin",
    agent: {
      ...originalClient.agent,
      history: {
        available: () => true,
        list: vi.fn(async () => [
          {
            ...agentSnapshot().session,
            id: "90",
            workspaceId: "7",
            archiveState: "archived" as const,
            lastEventSeq: "106",
            working: false as const,
          },
          {
            ...agentSnapshot().session,
            id: "91",
            workspaceId: "7",
            archiveState: "active" as const,
            lastEventSeq: "5",
            working: "working" as const,
          },
        ]),
        snapshot: vi.fn(async () => agentSnapshot()),
        events: vi.fn(async () => []),
      },
    },
  }
  configureClient(client)

  const agents = useAgentSessionsStore(activePinia)
  await agents.refresh()

  // Older daemon summary (seq 100 active) must not revert already-newer archived session 90 (seq 106).
  agents.reconcileArchiveStates({
    "90": { archiveState: "active", lastEventSeq: "100" },
    "91": { archiveState: "active", lastEventSeq: "5" },
  })
  expect(agents.sessions["90"]?.archiveState).toBe("archived")
  expect(agents.isWorking("90")).toBe(false)

  // Summary vs snapshot sequence priority for active session 91 stays unchanged.
  expect(agents.isWorking("91")).toBe("working")
  const liveSnap = agentSnapshot()
  liveSnap.session = { ...liveSnap.session, id: "91", workspaceId: "7", archiveState: "active", lastEventSeq: "5" }
  agents.views["91"] = { snapshot: liveSnap, events: [], loading: false, error: null, historySeq: "5", snapshotSeq: "5" }
  expect(agents.isWorking("91")).toBe(false)
})

test("reconciliation preserves archiving progress on active machine and isolates unopened peer machines with colliding session IDs", async () => {
  activePinia = createPinia()
  setActivePinia(activePinia)
  useWorkspaceAgentMode().value = true

  const sharedSessionId = "85"
  const workspaceId = "7"
  let archiveState: "archiving" | "archived" = "archiving"
  let archiveSeq = "110"

  const saApi: SuperAgentApi = {
    snapshot: vi.fn(),
    summary: vi.fn(async () => ({
      workspaces: [{
        workspaceId,
        unread: false,
        working: false as const,
        saActive: false,
        activeDelegatedSessionIds: [],
        delegatedCompletedSeqs: {},
      }],
      sessionArchiveStates: {
        [sharedSessionId]: { archiveState, lastEventSeq: archiveSeq },
      },
      generatedAt: "2026-12-01T09:00:00.000Z",
    })),
    send: vi.fn(),
    correct: vi.fn(),
    settings: vi.fn(),
  }

  const client: DeskfleetDesktopApi = {
    ...originalClient,
    platform: "darwin",
    target: { id: "72", local: true },
    superAgent: saApi,
    agent: {
      ...originalClient.agent,
      history: {
        available: () => true,
        list: vi.fn(async () => [{
          ...agentSnapshot().session,
          id: sharedSessionId,
          workspaceId,
          title: "Archiving Worker",
          context: "directory" as const,
          archiveState: "active" as const,
          lastEventSeq: "100",
          working: "working" as const,
        }]),
        snapshot: vi.fn(async () => agentSnapshot()),
        events: vi.fn(async () => []),
      },
    },
  }
  configureClient(client)

  const summaryStore = createWorkspaceAgentSummary({ host: client })
  const router = createTestRouter()
  await router.push({ name: "new-session" })

  const fleet = useFleetStore(activePinia)
  const agents = useAgentSessionsStore(activePinia)
  fleet.localDesktopTarget = { id: "72", name: "Studio Mac", online: true, desktop: false }
  fleet.catalog = {
    ...catalogFixture(),
    machineId: "72",
    machineName: "Studio Mac",
    workspaces: [{
      id: workspaceId,
      name: "deskfleet-app",
      worktrees: [{ id: "wt-main", workspaceId, directories: [{ path: "/code/deskfleet-app" }] }],
    }],
    sessions: [],
    sessionIds: [sharedSessionId],
  }
  await agents.refresh()

  // Seed a peer machine (id "73") with a colliding session ID "85" already archived at higher seq "999".
  const peerSaApi: SuperAgentApi = {
    snapshot: vi.fn(),
    summary: vi.fn(async () => ({
      workspaces: [],
      sessionArchiveStates: { [sharedSessionId]: { archiveState: "archived" as const, lastEventSeq: "999" } },
      generatedAt: "2026-12-01T09:00:00.000Z",
    })),
    send: vi.fn(),
    correct: vi.fn(),
    settings: vi.fn(),
  }
  await summaryStore.refreshMachine("73", { online: true, unopened: false, api: peerSaApi })

  const peerMachine = {
    id: "73",
    name: "Peer Mac",
    local: false,
    online: true,
    desktop: false,
    terminals: [],
    sessions: [],
    workspaces: [],
  }

  const Host = defineComponent({
    setup() {
      return () => h("div", [
        h(MachineSection, { machine: fleet.machines[0]! }),
        h(MachineSection, { machine: peerMachine }),
      ])
    },
  })

  const wrapper = mount(Host, {
    attachTo: document.body,
    global: {
      plugins: [activePinia, router, i18n],
      provide: {
        [platformClientKey as symbol]: client,
        [workspaceAgentSummaryKey as symbol]: summaryStore,
      },
    },
  })
  wrappers.push(wrapper)
  await flushPromises()

  // Peer machine "73" archived session "85" must NOT overwrite active machine "72"'s archiving session "85".
  expect(agents.sessions[sharedSessionId]?.archiveState).toBe("archiving")
  const projectRow = () => wrapper.get(`[data-project-workspace="${workspaceId}"]`)
  expect(projectRow().get("[data-open-project] [data-session-working]").attributes("data-session-working")).toBe("archiving")

  // Once machine "72" itself finishes archiving (seq 115), the indicator clears.
  archiveState = "archived"
  archiveSeq = "115"
  await summaryStore.refreshMachine("72", { online: true, unopened: false, api: saApi })
  await flushPromises()
  expect(agents.sessions[sharedSessionId]?.archiveState).toBe("archived")
  expect(agents.isWorking(sharedSessionId)).toBe(false)
  expect(projectRow().find("[data-open-project] [data-session-working]").exists()).toBe(false)
})

test("cold-start and persistent summary failure: archived 85 never renders or spins on first paint while active sibling 114 keeps spinning", async () => {
  const archivedId = "85"
  const siblingId = "114"
  const workspaceId = "7"

  for (const mode of ["catalog", "live-control", "persisted-restart"] as const) {
    window.localStorage.clear()

    // For persisted-restart, seed a previous boot that observed daemon summary 85: archived@494, then restart cleanly.
    if (mode === "persisted-restart") {
      activePinia = createPinia()
      setActivePinia(activePinia)
      useWorkspaceAgentMode().value = true
      const seedSa: SuperAgentApi = {
        snapshot: vi.fn(),
        summary: vi.fn(async () => ({
          workspaces: [{ workspaceId, unread: false, working: false as const, saActive: false, activeDelegatedSessionIds: [], delegatedCompletedSeqs: {} }],
          sessionArchiveStates: { [archivedId]: { archiveState: "archived" as const, lastEventSeq: "494" } },
          generatedAt: "2026-12-01T09:00:00.000Z",
        })),
        send: vi.fn(),
        correct: vi.fn(),
        settings: vi.fn(),
      }
      const seedSummary = createWorkspaceAgentSummary({ host: originalClient })
      await seedSummary.refreshMachine("72", { online: true, unopened: false, api: seedSa })
      seedSummary.dispose()
      disposePinia(activePinia)
      activePinia = undefined
    }

    activePinia = createPinia()
    setActivePinia(activePinia)
    useWorkspaceAgentMode().value = true

    let siblingWorking: "working" | false = false
    const failingSaApi: SuperAgentApi = {
      snapshot: vi.fn(),
      summary: vi.fn(async () => { throw new Error("daemon summary persistently unavailable") }),
      send: vi.fn(),
      correct: vi.fn(),
      settings: vi.fn(),
    }

    const client: DeskfleetDesktopApi = {
      ...originalClient,
      platform: "darwin",
      target: { id: "72", local: true },
      superAgent: failingSaApi,
      agent: {
        ...originalClient.agent,
        ...(mode === "live-control" ? {
          control: vi.fn(async (method: string) => {
            if (method === "_deskfleet/session/list") {
              return [
                { ...agentSnapshot().session, id: archivedId, workspaceId, title: "「撤回」与「停止」的区别与源码对比：", context: "directory", archiveState: "archived", lastEventSeq: "494" },
                { ...agentSnapshot().session, id: siblingId, workspaceId, title: "Active sibling worker", context: "worktree", archiveState: "active", lastEventSeq: "982" },
              ]
            }
            return undefined
          }) as DeskfleetDesktopApi["agent"]["control"],
        } : {}),
        history: {
          available: () => true,
          list: vi.fn(async () => [
            {
              ...agentSnapshot().session,
              id: archivedId,
              workspaceId,
              title: "「撤回」与「停止」的区别与源码对比：",
              context: "directory" as const,
              archiveState: "active" as const,
              lastEventSeq: "150",
              working: "working" as const,
            },
            {
              ...agentSnapshot().session,
              id: siblingId,
              workspaceId,
              title: "Active sibling worker",
              context: "worktree" as const,
              archiveState: "active" as const,
              lastEventSeq: "982",
              working: siblingWorking,
            },
          ]),
          snapshot: vi.fn(async () => agentSnapshot()),
          events: vi.fn(async () => []),
        },
      },
    }
    configureClient(client)

    const summaryStore = createWorkspaceAgentSummary({ host: client })
    const router = createTestRouter()
    await router.push({ name: "new-session" })

    const fleet = useFleetStore(activePinia)
    const agents = useAgentSessionsStore(activePinia)
    fleet.localDesktopTarget = { id: "72", name: "Studio Mac", online: true, desktop: false }
    fleet.catalog = {
      ...catalogFixture(),
      machineId: "72",
      machineName: "Studio Mac",
      workspaces: [{
        id: workspaceId,
        name: "deskfleet-app",
        worktrees: [
          { id: "wt-main", workspaceId, directories: [{ path: "/code/deskfleet-app" }] },
          { id: "wt-114", workspaceId, sessionId: siblingId, directories: [{ path: "/code/deskfleet-app/wt-114" }] },
        ],
      }],
      sessions: [],
      sessionIds: [archivedId, siblingId],
      ...(mode === "catalog" ? {
        sessionArchiveStates: {
          [archivedId]: { archiveState: "archived" as const, lastEventSeq: "494" },
          [siblingId]: { archiveState: "active" as const, lastEventSeq: "982" },
        },
      } : {}),
    }

    await agents.refresh()

    const Host = defineComponent({
      setup() {
        return () => h(MachineSection, { machine: fleet.machines[0]! })
      },
    })
    const wrapper = mount(Host, {
      attachTo: document.body,
      global: {
        plugins: [activePinia, router, i18n],
        provide: {
          [platformClientKey as symbol]: client,
          [workspaceAgentSummaryKey as symbol]: summaryStore,
        },
      },
    })
    wrappers.push(wrapper)
    await flushPromises()

    const projectRow = () => wrapper.get(`[data-project-workspace="${workspaceId}"]`)
    const toggleWorkers = () => projectRow().get('button[aria-label="Sessions in deskfleet-app"]')

    // 1) No active sibling + summary failing: collapsed project and Worker row must NOT spin on first render.
    expect(agents.views[archivedId]).toBeUndefined()
    expect(agents.sessions[archivedId]?.archiveState).toBe("archived")
    expect(agents.isWorking(archivedId)).toBe(false)
    expect(projectRow().find("[data-open-project] [data-session-working]").exists()).toBe(false)
    await toggleWorkers().trigger("click")
    await flushPromises()
    expect(projectRow().find(`a[href^="/sessions/${archivedId}"]`).exists()).toBe(false)

    // 2) Active sibling 114 starts running while summary STILL fails: cannot pass by hiding all running states.
    siblingWorking = "working"
    await agents.refresh()
    await flushPromises()
    expect(agents.isWorking(siblingId)).toBe("working")
    expect(projectRow().get(`a[href^="/sessions/${siblingId}"] [data-session-working]`).attributes("data-session-working")).toBe("working")
    expect(projectRow().find(`a[href^="/sessions/${archivedId}"]`).exists()).toBe(false)
    await toggleWorkers().trigger("click")
    await flushPromises()
    expect(projectRow().get("[data-open-project] [data-session-working]").attributes("data-session-working")).toBe("working")

    wrapper.unmount()
    wrappers.pop()
    summaryStore.dispose()
    disposePinia(activePinia)
    activePinia = undefined
  }
})

test("archive regression guard (snapshot entry): late seq-less legacy WorkspaceAgentView snapshot cannot overwrite restored active@502", async () => {
  activePinia = createPinia()
  setActivePinia(activePinia)
  useWorkspaceAgentMode().value = true

  const sessionId = "85"
  const workspaceId = "7"

  let resolveStaleSnapshot!: () => void
  const snapshotGate = new Promise<void>(resolve => { resolveStaleSnapshot = resolve })

  const saApi: SuperAgentApi = {
    snapshot: vi.fn(async () => {
      await snapshotGate
      return {
        workspaceId,
        provider: "codex",
        supportsTicketArchive: true,
        // Older daemon omits sessionArchiveStates; ticket carries seq-less stale archived.
        tickets: [{
          id: "ticket-85",
          title: "「撤回」与「停止」",
          scope: "Check",
          summary: "Done",
          provider: "codex",
          sessionId,
          archiveState: "archived" as const,
          workerContext: "directory" as const,
          updatedAt: "2026-11-27T17:34:19.999Z",
        }],
        messages: [],
      }
    }),
    summary: vi.fn(async () => ({
      workspaces: [{ workspaceId, unread: false, working: false as const, saActive: false, activeDelegatedSessionIds: [], delegatedCompletedSeqs: {} }],
      generatedAt: "2026-12-01T09:00:00.000Z",
    })),
    send: vi.fn(),
    correct: vi.fn(),
    settings: vi.fn(),
  }

  const restoredRecord = {
    ...agentSnapshot().session,
    id: sessionId,
    workspaceId,
    title: "「撤回」与「停止」的区别与源码对比：",
    context: "directory" as const,
    archiveState: "active" as const,
    lastEventSeq: "502",
    working: "working" as const,
  }

  const client: DeskfleetDesktopApi = {
    ...originalClient,
    platform: "darwin",
    target: { id: "72", local: true },
    superAgent: saApi,
    agent: {
      ...originalClient.agent,
      history: {
        available: () => true,
        list: vi.fn(async () => [{ ...restoredRecord }]),
        snapshot: vi.fn(async () => agentSnapshot()),
        events: vi.fn(async () => []),
      },
    },
  }
  configureClient(client)

  const summaryStore = createWorkspaceAgentSummary({ host: client })
  const router = createTestRouter()
  await router.push({ name: "workspace-agent", params: { workspaceId } })

  const fleet = useFleetStore(activePinia)
  const agents = useAgentSessionsStore(activePinia)
  fleet.localDesktopTarget = { id: "72", name: "Studio Mac", online: true, desktop: false }
  fleet.catalog = {
    ...catalogFixture(),
    machineId: "72",
    machineName: "Studio Mac",
    workspaces: [{
      id: workspaceId,
      name: "deskfleet-app",
      worktrees: [{ id: "wt-main", workspaceId, directories: [{ path: "/code/deskfleet-app" }] }],
    }],
    sessions: [],
    sessionIds: [sessionId],
  }

  const Host = defineComponent({
    setup() {
      return () => h("div", [
        h(MachineSection, { machine: fleet.machines[0]! }),
        h(WorkspaceAgentView, { api: saApi, workspaceId }),
      ])
    },
  })

  const wrapper = mount(Host, {
    attachTo: document.body,
    global: {
      plugins: [activePinia, router, i18n],
      provide: {
        [platformClientKey as symbol]: client,
        [workspaceAgentSummaryKey as symbol]: summaryStore,
      },
      stubs: {
        PaneHeader: { template: '<header><slot /><slot name="actions" /></header>' },
        AgentMarkdown: { props: ["text"], template: "<span>{{ text }}</span>" },
      },
    },
  })
  wrappers.push(wrapper)
  await flushPromises()

  // Session 85 is already restored and actively running at seq 502 before the stale snapshot arrives.
  await agents.refresh()
  await flushPromises()
  expect(agents.sessions[sessionId]?.archiveState).toBe("active")
  expect(agents.sessions[sessionId]?.lastEventSeq).toBe("502")
  expect(agents.isWorking(sessionId)).toBe("working")

  // Late seq-less legacy snapshot resolves with stale archived: must NOT borrow 502 or hide active@502.
  resolveStaleSnapshot()
  await flushPromises()
  expect(agents.sessions[sessionId]?.archiveState).toBe("active")
  expect(agents.isWorking(sessionId)).toBe("working")

  // Refreshing the same active@502 list record still keeps 85 active and working (no poisoned 502 override).
  await agents.refresh()
  await flushPromises()
  expect(agents.sessions[sessionId]?.archiveState).toBe("active")
  expect(agents.isWorking(sessionId)).toBe("working")

  const projectRow = () => wrapper.get(`[data-project-workspace="${workspaceId}"]`)
  expect(projectRow().get("[data-open-project] [data-session-working]").attributes("data-session-working")).toBe("working")
})

test("archive regression guard (confirmArchive entry): late archive confirmation callback cannot overwrite restored active@502", async () => {
  for (const variant of ["seq-less-legacy", "stale-sequenced"] as const) {
    activePinia = createPinia()
    setActivePinia(activePinia)
    useWorkspaceAgentMode().value = true

    const sessionId = "85"
    const ticketId = "ticket-85"
    const workspaceId = "7"

    let historyList = [{
      ...agentSnapshot().session,
      id: sessionId,
      workspaceId,
      title: "「撤回」与「停止」的区别与源码对比：",
      context: "directory" as const,
      archiveState: "active" as const,
      lastEventSeq: "490",
      working: "working" as const,
    }]

    const saSnapshot = ref<SuperSnapshot>({
      workspaceId,
      provider: "codex",
      supportsTicketArchive: true,
      tickets: [{
        id: ticketId,
        title: "「撤回」与「停止」",
        scope: "Check",
        summary: "Working",
        provider: "codex",
        sessionId,
        status: "working",
        workerContext: "directory",
        updatedAt: "2026-11-27T17:30:00.000Z",
      }],
      messages: [],
    })

    let resolveArchive!: () => void
    const archiveGate = new Promise<void>(resolve => { resolveArchive = resolve })
    let archiveCalled!: () => void
    const archiveStarted = new Promise<void>(resolve => { archiveCalled = resolve })

    const saApi: SuperAgentApi = {
      snapshot: vi.fn(async () => saSnapshot.value),
      summary: vi.fn(async () => ({
        workspaces: [{ workspaceId, unread: false, working: false as const, saActive: false, activeDelegatedSessionIds: [], delegatedCompletedSeqs: {} }],
        generatedAt: "2026-12-01T09:00:00.000Z",
      })),
      archiveTicket: vi.fn(async () => {
        archiveCalled()
        await archiveGate
        const staleSnapshot: SuperSnapshot = {
          ...saSnapshot.value,
          tickets: saSnapshot.value.tickets.map(ticket => ({ ...ticket, status: undefined, archiveState: "archived" as const })),
          ...(variant === "stale-sequenced" ? {
            sessionArchiveStates: { [sessionId]: { archiveState: "archived" as const, lastEventSeq: "494" } },
          } : {}),
        }
        saSnapshot.value = staleSnapshot
        return staleSnapshot
      }),
      send: vi.fn(),
      correct: vi.fn(),
      settings: vi.fn(),
    }

    const client: DeskfleetDesktopApi = {
      ...originalClient,
      platform: "darwin",
      target: { id: "72", local: true },
      superAgent: saApi,
      agent: {
        ...originalClient.agent,
        history: {
          available: () => true,
          list: vi.fn(async () => historyList.map(item => ({ ...item }))),
          snapshot: vi.fn(async () => agentSnapshot()),
          events: vi.fn(async () => []),
        },
      },
    }
    configureClient(client)

    const summaryStore = createWorkspaceAgentSummary({ host: client })
    const router = createTestRouter()
    await router.push({ name: "workspace-agent", params: { workspaceId } })

    const fleet = useFleetStore(activePinia)
    const agents = useAgentSessionsStore(activePinia)
    fleet.localDesktopTarget = { id: "72", name: "Studio Mac", online: true, desktop: false }
    fleet.catalog = {
      ...catalogFixture(),
      machineId: "72",
      machineName: "Studio Mac",
      workspaces: [{
        id: workspaceId,
        name: "deskfleet-app",
        worktrees: [{ id: "wt-main", workspaceId, directories: [{ path: "/code/deskfleet-app" }] }],
      }],
      sessions: [],
      sessionIds: [sessionId],
    }
    await agents.refresh()

    const Host = defineComponent({
      setup() {
        return () => h("div", [
          h(MachineSection, { machine: fleet.machines[0]! }),
          h(WorkspaceAgentView, { api: saApi, workspaceId }),
        ])
      },
    })

    const wrapper = mount(Host, {
      attachTo: document.body,
      global: {
        plugins: [activePinia, router, i18n],
        provide: {
          [platformClientKey as symbol]: client,
          [workspaceAgentSummaryKey as symbol]: summaryStore,
        },
        stubs: {
          PaneHeader: { template: '<header><slot /><slot name="actions" /></header>' },
          AgentMarkdown: { props: ["text"], template: "<span>{{ text }}</span>" },
        },
      },
    })
    wrappers.push(wrapper)
    await flushPromises()

    // Trigger confirmArchive on ticket 85 while it is in flight.
    const page = new DOMWrapper(document.body)
    await wrapper.get("header button").trigger("click")
    await flushPromises()
    const panelId = wrapper.get("header button").attributes("aria-controls")!
    const panel = new DOMWrapper(document.getElementById(panelId)!)
    await panel.get(`button[aria-label="${i18n.global.t("superAgent.archiveTicket")} · 「撤回」与「停止」"]`).trigger("click")
    await flushPromises()
    const confirming = page.get('[role="dialog"]').findAll("button").at(-1)!.trigger("click")
    await archiveStarted

    // Before the archive callback resolves, session 85 was already restored and is running at seq 502.
    historyList = [{ ...historyList[0]!, archiveState: "active", lastEventSeq: "502", working: "working" }]
    await agents.refresh()
    await flushPromises()
    expect(agents.sessions[sessionId]?.archiveState).toBe("active")
    expect(agents.sessions[sessionId]?.lastEventSeq).toBe("502")
    expect(agents.isWorking(sessionId)).toBe("working")

    // Now the late archiveTicket confirmation resolves: must NOT borrow 502 or overwrite active@502.
    resolveArchive()
    await confirming
    await flushPromises()
    expect(agents.sessions[sessionId]?.archiveState).toBe("active")
    expect(agents.isWorking(sessionId)).toBe("working")

    // Re-refreshing active@502 still keeps 85 active and spinning.
    await agents.refresh()
    await flushPromises()
    expect(agents.sessions[sessionId]?.archiveState).toBe("active")
    expect(agents.isWorking(sessionId)).toBe("working")
    expect(wrapper.get(`[data-project-workspace="${workspaceId}"]`).get("[data-open-project] [data-session-working]").attributes("data-session-working")).toBe("working")

    wrapper.unmount()
    wrappers.pop()
    summaryStore.dispose()
    disposePinia(activePinia)
    activePinia = undefined
  }
})

test("cold-start when Central rejects _deskfleet/session/list (400 unsupported management method), cached catalog lacks archive states, and SA summary is delayed or failing", async () => {
  const archivedId = "85"
  const siblingId = "114"
  const workspaceId = "7"

  for (const fallback of ["live-catalog", "direct-channel"] as const) {
    for (const summaryMode of ["delayed", "failing"] as const) {
      window.localStorage.clear()
      activePinia = createPinia()
      setActivePinia(activePinia)
      useWorkspaceAgentMode().value = true

      let siblingWorking: "working" | false = false
      let resolveSummary!: () => void
      const summaryGate = new Promise<void>(resolve => { resolveSummary = resolve })
      let controlListCalls = 0
      const channelMethods: string[] = []

      const saApi: SuperAgentApi = {
        snapshot: vi.fn(),
        summary: vi.fn(async () => {
          if (summaryMode === "failing") throw new Error("SA summary unavailable")
          await summaryGate
          return {
            workspaces: [{ workspaceId, unread: false, working: false as const, saActive: false, activeDelegatedSessionIds: [], delegatedCompletedSeqs: {} }],
            sessionArchiveStates: {
              [archivedId]: { archiveState: "archived" as const, lastEventSeq: "494" },
              [siblingId]: { archiveState: "active" as const, lastEventSeq: "982" },
            },
            generatedAt: "2026-12-02T04:40:00.000Z",
          }
        }),
        send: vi.fn(),
        correct: vi.fn(),
        settings: vi.fn(),
      }

      const cachedCatalog = {
        ...catalogFixture(),
        machineId: "72",
        machineName: "Studio Mac",
        workspaces: [{
          id: workspaceId,
          name: "deskfleet-app",
          worktrees: [
            { id: "wt-main", workspaceId, directories: [{ path: "/code/deskfleet-app" }] },
            { id: "wt-114", workspaceId, sessionId: siblingId, directories: [{ path: "/code/deskfleet-app/wt-114" }] },
          ],
        }],
        sessions: [],
        sessionIds: [archivedId, siblingId],
      }

      const liveCatalog = fallback === "live-catalog"
        ? {
            ...cachedCatalog,
            sessionArchiveStates: {
              [archivedId]: { archiveState: "archived" as const, lastEventSeq: "494" },
              [siblingId]: { archiveState: "active" as const, lastEventSeq: "982" },
            },
          }
        : cachedCatalog

      const makeDirectChannel = () => {
        const listeners = new Map<string, Set<(event: unknown) => void>>()
        const channel = {
          readyState: "connecting" as "connecting" | "open" | "closed",
          binaryType: "arraybuffer",
          bufferedAmount: 0,
          bufferedAmountLowThreshold: 0,
          onopen: null as ((event: unknown) => void) | null,
          onmessage: null as ((event: { data: ArrayBuffer }) => void) | null,
          onclose: null as ((event: unknown) => void) | null,
          onerror: null as ((event: unknown) => void) | null,
          addEventListener(type: string, listener: (event: unknown) => void, options?: { once?: boolean }) {
            const wrapped = options?.once
              ? (event: unknown) => { listeners.get(type)?.delete(wrapped); listener(event) }
              : listener
            const bucket = listeners.get(type) ?? new Set()
            bucket.add(wrapped)
            listeners.set(type, bucket)
          },
          removeEventListener(type: string, listener: (event: unknown) => void) {
            listeners.get(type)?.delete(listener)
          },
          send(data: string | Uint8Array | ArrayBuffer) {
            const bytes = typeof data === "string"
              ? new TextEncoder().encode(data)
              : data instanceof ArrayBuffer
                ? new Uint8Array(data)
                : data
            const text = new TextDecoder().decode(bytes)
            for (const line of text.split("\n").filter(Boolean)) {
              const req = JSON.parse(line) as { id: number; method: string }
              channelMethods.push(req.method)
              const result = req.method === "initialize"
                ? { protocolVersion: 1 }
                : req.method === "_deskfleet/session/list"
                  ? [
                      { ...agentSnapshot().session, id: archivedId, workspaceId, title: "「撤回」与「停止」的区别与源码对比：", context: "directory", archiveState: "archived", lastEventSeq: "494" },
                      { ...agentSnapshot().session, id: siblingId, workspaceId, title: "Active sibling worker", context: "worktree", archiveState: "active", lastEventSeq: "982" },
                    ]
                  : null
              queueMicrotask(() => {
                const payload = new TextEncoder().encode(`${JSON.stringify({ jsonrpc: "2.0", id: req.id, result })}\n`)
                const event = { data: payload.buffer }
                channel.onmessage?.(event)
                for (const listener of [...(listeners.get("message") ?? [])]) listener(event)
              })
            }
          },
          close() {
            if (channel.readyState === "closed") return
            channel.readyState = "closed"
            channel.onclose?.({})
            for (const listener of [...(listeners.get("close") ?? [])]) listener({})
          },
        }
        queueMicrotask(() => {
          if (channel.readyState !== "closed") {
            channel.readyState = "open"
            channel.onopen?.({})
            for (const listener of [...(listeners.get("open") ?? [])]) listener({})
          }
        })
        return channel
      }

      const client: DeskfleetDesktopApi = {
        ...originalClient,
        platform: "darwin",
        target: { id: "72", local: true },
        superAgent: saApi,
        catalog: {
          ...originalClient.catalog,
          list: vi.fn(async (options?: { live?: boolean; background?: boolean }) =>
            options?.live ? structuredClone(liveCatalog) : structuredClone(cachedCatalog),
          ),
        },
        agent: {
          ...originalClient.agent,
          control: vi.fn(async (method: string) => {
            if (method === "_deskfleet/session/list") {
              controlListCalls++
              throw new Error("unsupported management method")
            }
            return undefined
          }) as DeskfleetDesktopApi["agent"]["control"],
          ...(fallback === "direct-channel" ? { connectChannel: vi.fn(() => makeDirectChannel() as never) } : {}),
          history: {
            available: () => true,
            list: vi.fn(async () => [
              {
                ...agentSnapshot().session,
                id: archivedId,
                workspaceId,
                title: "「撤回」与「停止」的区别与源码对比：",
                context: "directory" as const,
                archiveState: "active" as const,
                lastEventSeq: "150",
                working: "working" as const,
              },
              {
                ...agentSnapshot().session,
                id: siblingId,
                workspaceId,
                title: "Active sibling worker",
                context: "worktree" as const,
                archiveState: "active" as const,
                lastEventSeq: "982",
                working: siblingWorking,
              },
            ]),
            snapshot: vi.fn(async () => agentSnapshot()),
            events: vi.fn(async () => []),
          },
        },
      }
      configureClient(client)

      const summaryStore = createWorkspaceAgentSummary({ host: client })
      const router = createTestRouter()
      await router.push({ name: "new-session" })

      const fleet = useFleetStore(activePinia)
      const agents = useAgentSessionsStore(activePinia)
      fleet.localDesktopTarget = { id: "72", name: "Studio Mac", online: true, desktop: false }
      // Cached catalog has NO sessionArchiveStates yet.
      fleet.catalog = structuredClone(cachedCatalog)

      await agents.refresh()

      const Host = defineComponent({
        setup() {
          return () => h(MachineSection, { machine: fleet.machines[0]! })
        },
      })
      const wrapper = mount(Host, {
        attachTo: document.body,
        global: {
          plugins: [activePinia, router, i18n],
          provide: {
            [platformClientKey as symbol]: client,
            [workspaceAgentSummaryKey as symbol]: summaryStore,
          },
        },
      })
      wrappers.push(wrapper)
      await flushPromises()

      const projectRow = () => wrapper.get(`[data-project-workspace="${workspaceId}"]`)
      const toggleWorkers = () => projectRow().get('button[aria-label="Sessions in deskfleet-app"]')

      // FIRST RENDER while summary is STILL delayed (summaryGate unresolved) OR failing:
      // 85 must be archived/hidden/idle and collapsed project must NOT spin when no sibling runs.
      expect(agents.views[archivedId]).toBeUndefined()
      expect(agents.sessions[archivedId]?.archiveState).toBe("archived")
      expect(agents.isWorking(archivedId)).toBe(false)
      expect(agents.error).toBeNull()
      expect(projectRow().find("[data-open-project] [data-session-working]").exists()).toBe(false)
      await toggleWorkers().trigger("click")
      await flushPromises()
      expect(projectRow().find(`a[href^="/sessions/${archivedId}"]`).exists()).toBe(false)

      // Sibling 114 starts running while summary is STILL delayed/failing: collapsed project MUST spin,
      // proving we did not suppress running states, and rejected _deskfleet/session/list is not spammed again.
      siblingWorking = "working"
      await agents.refresh()
      await flushPromises()
      expect(controlListCalls).toBe(1)
      expect(agents.isWorking(siblingId)).toBe("working")
      expect(projectRow().get(`a[href^="/sessions/${siblingId}"] [data-session-working]`).attributes("data-session-working")).toBe("working")
      expect(projectRow().find(`a[href^="/sessions/${archivedId}"]`).exists()).toBe(false)
      await toggleWorkers().trigger("click")
      await flushPromises()
      expect(projectRow().get("[data-open-project] [data-session-working]").attributes("data-session-working")).toBe("working")
      expect(channelMethods).not.toContain("_deskfleet/session/subscribe")

      resolveSummary()
      await flushPromises()
      wrapper.unmount()
      wrappers.pop()
      summaryStore.dispose()
      disposePinia(activePinia)
      activePinia = undefined
    }
  }
})

test("unopened machine refresh keeps Central active@500 and clears stale archiving@492 even when SA summary fails, while preserving genuine archiving", async () => {
  window.localStorage.clear()
  activePinia = createPinia()
  setActivePinia(activePinia)
  useWorkspaceAgentMode().value = true

  const machine = {
    id: "m-remote",
    teamId: "team-1",
    name: "Remote Mac",
    originId: "origin-remote",
    localMachineId: "1",
    online: true,
    capabilities: { superAgent: true },
  }

  let centralSessions: Array<{
    session: ReturnType<typeof agentSnapshot>["session"]
    turns: never[]
    permissions: never[]
    elicitations: never[]
  }> = [
    {
      session: { ...agentSnapshot().session, id: "85", workspaceId: "7", archiveState: "archiving", lastEventSeq: "492" },
      turns: [],
      permissions: [],
      elicitations: [],
    },
  ]

  const central = {
    sessions: vi.fn(async () => centralSessions.map(item => structuredClone(item))),
    onEvent: () => () => {},
    createPeer: vi.fn(async () => { throw new Error("SA summary transport failed") }),
  }

  const accountSession = {
    account: ref({ serverUrl: "https://fleet.example", user: { id: "u-1" } }),
    teamId: ref("team-1"),
    localMachineId: ref("m-local"),
    enrollment: ref(null),
    machines: ref([machine]),
    central,
  }

  const host: DeskfleetDesktopApi = {
    ...originalClient,
    platform: "darwin",
    remoteWorkspaceAgent: true,
  }

  const summaryStore = createWorkspaceAgentSummary({ host, session: accountSession as never })

  // Seed ready state where machine previously observed archiving@492 via SA summary.
  const seedSa: SuperAgentApi = {
    snapshot: vi.fn(),
    summary: vi.fn(async () => ({
      workspaces: [],
      sessionArchiveStates: { "85": { archiveState: "archiving" as const, lastEventSeq: "492" } },
      generatedAt: "2026-12-02T04:00:00.000Z",
    })),
    send: vi.fn(),
    correct: vi.fn(),
    settings: vi.fn(),
  }
  await summaryStore.refreshMachine(machine.id, { online: true, unopened: false, api: seedSa })

  // Poll 1 (unopened): first refresh succeeds (without SA capability yet) with Central archiving@492 -> archiving shown.
  await summaryStore.refreshMachine(machine.id, { online: true, unopened: true, machine: { ...machine, capabilities: {} } as never })
  const beforeRestore = computeMachineSidebarSummary({
    online: true,
    unopened: true,
    filter: "all",
    hiddenWorkspaceIds: new Set(),
    defaultSessions: [],
    workspaces: [],
    unassignedSessions: [],
    sessionIndicator: () => false,
    saSummary: summaryStore.machineState(machine.id),
  })
  expect(beforeRestore.machineWorking).toBe("archiving")
  expect(beforeRestore.counts.working).toBe(1)

  // Poll 2 (unopened): Worker 85 restored to active@500 in Central, while SA summary fails on superAgent-capable machine.
  // Must apply Central's active@500 instead of discarding it, clearing stale archiving@492!
  centralSessions = [
    {
      session: { ...agentSnapshot().session, id: "85", workspaceId: "7", archiveState: "active" as const, lastEventSeq: "500" },
      turns: [],
      permissions: [],
      elicitations: [],
    },
  ]
  await summaryStore.refreshMachine(machine.id, { online: true, unopened: true, machine: machine as never })
  const afterRestore = computeMachineSidebarSummary({
    online: true,
    unopened: true,
    filter: "all",
    hiddenWorkspaceIds: new Set(),
    defaultSessions: [],
    workspaces: [],
    unassignedSessions: [],
    sessionIndicator: () => false,
    saSummary: summaryStore.machineState(machine.id),
  })
  expect(afterRestore.machineWorking).toBe(false)
  expect(afterRestore.counts.working).toBe(0)
  expect(afterRestore.workerWorkingById.get("85")).toBe(false)

  // Poll 3 (unopened): Sibling 87 is genuinely archiving@492 while SA summary STILL fails -> preserved.
  centralSessions = [
    ...centralSessions,
    {
      session: { ...agentSnapshot().session, id: "87", workspaceId: "7", archiveState: "archiving" as const, lastEventSeq: "492" },
      turns: [],
      permissions: [],
      elicitations: [],
    },
  ]
  await summaryStore.refreshMachine(machine.id, { online: true, unopened: true, machine: machine as never })
  const withGenuineArchiving = computeMachineSidebarSummary({
    online: true,
    unopened: true,
    filter: "all",
    hiddenWorkspaceIds: new Set(),
    defaultSessions: [],
    workspaces: [],
    unassignedSessions: [],
    sessionIndicator: () => false,
    saSummary: summaryStore.machineState(machine.id),
  })
  expect(withGenuineArchiving.machineWorking).toBe("archiving")
  expect(withGenuineArchiving.counts.working).toBe(1)
  expect(withGenuineArchiving.workerWorkingById.get("85")).toBe(false)
  expect(withGenuineArchiving.workerWorkingById.get("87")).toBe("archiving")

  summaryStore.dispose()
})

test("after caching 400 unsupported management method, reconnecting before roster stays off connectChannel and does not block Central active@500", async () => {
  const machine: Machine = {
    id: "m-reconnect",
    teamId: "t-reconnect",
    name: "Studio Mac",
    originId: "origin-reconnect",
    localMachineId: "1",
    online: true,
    capabilities: {},
  }
  const workerId = "85"
  const snapshotRows = (
    archiveState: "active" | "archiving" | "archived",
    lastEventSeq: string,
    turns: Array<{ id: string; state: "running" }> = [],
  ) => [{
    session: {
      ...agentSnapshot().session,
      id: workerId,
      workspaceId: "7",
      title: "「撤回」与「停止」的区别与源码对比：",
      archiveState,
      lastEventSeq,
    },
    turns,
    permissions: [],
    elicitations: [],
  }]

  let centralRows = snapshotRows("archiving", "492")
  let liveArchiveStates: Record<string, { archiveState: "active" | "archiving" | "archived"; lastEventSeq: string }> = {
    [workerId]: { archiveState: "archiving", lastEventSeq: "492" },
  }
  let rpcCalls = 0
  let controlListCalls = 0
  let liveCatalogCalls = 0
  let localOpens = 0
  let centralEvent: ((event: CentralEvent) => void) | undefined
  let releasePeer: (() => void) | undefined
  const peerGate = new Promise<void>(resolve => { releasePeer = resolve })

  const cachedCatalog = {
    machineName: machine.name,
    workspaces: [],
    worktrees: [],
    sessions: [],
    sessionIds: [workerId],
  }
  const central = {
    onEvent(listener: (event: CentralEvent) => void) {
      centralEvent = listener
      return () => {}
    },
    async rpc(_teamId: string, _machineId: string, method: string) {
      rpcCalls++
      if (method === "_deskfleet/session/list") {
        controlListCalls++
        throw new Error("unsupported management method")
      }
      if (method === "catalogList") {
        liveCatalogCalls++
        return { ...cachedCatalog, sessionArchiveStates: liveArchiveStates }
      }
      throw new Error(`unexpected rpc: ${method}`)
    },
    async catalog() {
      return { snapshot: cachedCatalog }
    },
    async sessions() {
      return centralRows
    },
  } as unknown as CentralApi

  const host = {
    ...originalClient,
    platform: "darwin" as const,
    localChannels: {
      async open() {
        localOpens++
        await peerGate
      },
      async close() {},
      async send() {},
      onEvent() { return () => {} },
    },
  } as unknown as DeskfleetDesktopApi

  const runtime = remoteMachineClient(host, central, machine, { local: true, rosterReady: true })
  const pinia = createPinia()
  activePinia = pinia
  setActivePinia(pinia)
  configureClient(runtime.api)

  try {
    const store = useAgentSessionsStore(pinia)
    // 1. Cold start: Central rejects _deskfleet/session/list (caches controlUnsupported),
    // live catalogList resolves archiving@492 without opening localChannels.
    await store.refresh()
    expect(controlListCalls).toBe(1)
    expect(liveCatalogCalls).toBe(1)
    expect(localOpens).toBe(0)
    expect(store.sessions[workerId]?.archiveState).toBe("archiving")
    expect(resolveSessionIndicator(store.sessions[workerId]!, store.isWorking)).toBe("archiving")

    // 2. Signaling reconnect sets awaitingRoster=true; Central already has restored active@500.
    // Refresh MUST NOT open localChannels or block waiting on peerGate before roster settles.
    centralEvent?.({ type: "connection", connected: true })
    expect(runtime.api.agent.control!("_deskfleet/session/list", {})).toBeUndefined()
    centralRows = snapshotRows("active", "500")

    const refreshResult = await Promise.race([
      store.refresh(undefined, { background: true }).then(() => "settled" as const),
      new Promise<"blocked">(resolve => setTimeout(() => resolve("blocked"), 100)),
    ])
    expect(refreshResult).toBe("settled")
    expect(localOpens).toBe(0)
    expect(rpcCalls).toBe(2)
    expect(store.sessions[workerId]?.archiveState).toBe("active")
    expect(store.sessions[workerId]?.lastEventSeq).toBe("500")
    expect(resolveSessionIndicator(store.sessions[workerId]!, store.isWorking)).toBe(false)
    expect(store.views[workerId]).toBeUndefined()

    // 3. Once roster refreshes, live catalogList fallback resumes cleanly and reconciles
    // a stale Central active@150+working record to archived@504 without opening localChannels.
    centralRows = snapshotRows("active", "150", [{ id: "t-stale", state: "running" }])
    liveArchiveStates = { [workerId]: { archiveState: "archived", lastEventSeq: "504" } }
    runtime.updateMachine({ ...machine, online: true }, true)
    await store.refresh(undefined, { background: true })
    expect(controlListCalls).toBe(1)
    expect(liveCatalogCalls).toBe(2)
    expect(localOpens).toBe(0)
    expect(store.sessions[workerId]?.archiveState).toBe("archived")
    expect(resolveSessionIndicator(store.sessions[workerId]!, store.isWorking)).toBe(false)
  } finally {
    releasePeer?.()
    runtime.dispose()
  }
})
