import { flushPromises, mount, type VueWrapper } from "@vue/test-utils"
import { createPinia, disposePinia, setActivePinia } from "pinia"
import { afterEach, expect, test, vi } from "vitest"
import { computed, shallowReactive } from "vue"
import { createMemoryHistory, createRouter } from "vue-router"
import { getClient } from "@deskfleet/client/platform"
import type { DeskfleetDesktopApi } from "@deskfleet/client/desktop-api"
import { i18n } from "../../i18n/index.ts"
import { accountSessionKey, createAccountSession, type AccountSession } from "../../composables/useAccountSession.ts"
import { machineRuntimesKey, type MachineRuntime, type MachineRuntimes } from "../../composables/useMachineRuntimes.ts"
import { platformClientKey } from "../../composables/usePlatformClient.ts"
import { createSidebarFilter } from "../../composables/useSidebarFilter.ts"
import { createSidebarOrder } from "../../composables/useSidebarOrder.ts"
import { createSidebarPanel } from "../../composables/useSidebarPanel.ts"
import { useWorkspaceAgentMode } from "../../services/workspace-agent-navigation.ts"
import { useAgentSessionsStore } from "../../stores/agent-sessions.ts"
import { useFleetStore } from "../../stores/fleet.ts"
import { useLayoutStore } from "../../stores/layout.ts"
import { usePinnedSessionsStore } from "../../stores/pinned-sessions.ts"
import { agentSnapshot } from "../../test/agent.ts"
import { fakeCentral, machineFixture } from "../../test/central.ts"
import AppSidebar from "./AppSidebar.vue"

let wrapper: VueWrapper | undefined
let pinia: ReturnType<typeof createPinia> | undefined
let activeAccount: AccountSession | undefined

function createTestRouter() {
  return createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: "/", name: "new-session", component: {} },
      { path: "/projects/new", name: "new-project", component: {} },
      { path: "/search", name: "search", component: {} },
      { path: "/desktops", name: "remote-desktops", component: {} },
      { path: "/schedules/:scheduleId?", name: "schedules", component: {} },
      { path: "/sessions/archived", name: "archived-sessions", component: {} },
      { path: "/sessions/:sessionId", name: "session", component: {} },
      { path: "/terminals/:terminalId", name: "terminal", component: {} },
      { path: "/machines/:machineId/control", name: "machine-control", component: {} },
      { path: "/workspaces/:workspaceId/agent", name: "workspace-agent", component: {} },
      { path: "/settings/preferences", name: "settings", component: {} },
      { path: "/super-agent", name: "super-agent", component: {} },
    ],
  })
}

async function mountSidebar(options: {
  account?: AccountSession
  client?: DeskfleetDesktopApi
  runtimes?: MachineRuntimes
} = {}) {
  pinia = createPinia()
  setActivePinia(pinia)
  const router = createTestRouter()
  await router.push("/")
  wrapper = mount(AppSidebar, {
    attachTo: document.body,
    global: {
      plugins: [pinia, router, i18n],
      provide: {
        ...(options.client && { [platformClientKey as symbol]: options.client }),
        ...(options.account && { [accountSessionKey as symbol]: options.account }),
        ...(options.runtimes && { [machineRuntimesKey as symbol]: options.runtimes }),
      },
      stubs: {
        Teleport: { inheritAttrs: false, template: "<slot />" },
        WindowToolbar: true,
        TeamSwitcher: true,
        SidebarNavigation: true,
        PinnedSessions: true,
        MachineSection: true,
        MachineSidebarSurface: true,
        AccountNotices: true,
        ProviderUpdateNotice: true,
        AppUpdateNotice: true,
        SidebarFooter: true,
      },
    },
  })
  await flushPromises()
  return { wrapper, fleet: useFleetStore(pinia) }
}

interface SetupFullOptions {
  path?: string
  workspaceSessions?: { id: string; title: string; archiveState?: "active" | "archiving" | "archived" }[]
  machineSessions?: { id: string; title: string; archiveState?: "active" | "archiving" | "archived" }[]
}

async function setupFullSidebar(options: SetupFullOptions = {}) {
  pinia = createPinia()
  setActivePinia(pinia)
  vi.spyOn(window, "matchMedia").mockImplementation(query => Object.assign(new EventTarget(), {
    matches: query.includes("prefers-reduced-motion"),
    media: query,
  }) as MediaQueryList)

  const router = createTestRouter()
  const fleet = useFleetStore()
  const agents = useAgentSessionsStore()
  const workspaceSessions = options.workspaceSessions ?? [
    { id: "ws-1", title: "Workspace session 1", archiveState: "active" },
  ]
  const machineSessions = options.machineSessions ?? []

  fleet.localDesktopTarget = { id: "local-daemon", name: "Mac Studio", online: true, desktop: true }
  fleet.catalog = {
    teamId: "team-1",
    machineId: "local-daemon",
    machineName: "Mac Studio",
    sessionIds: [],
    sessions: [],
    workspaces: [{
      id: "ws-alpha",
      name: "Alpha",
      worktrees: [{ id: "wt-main", directories: [{ path: "/repo/alpha" }] }],
    }],
  }
  fleet.catalogReady = true

  let timestamp = 1_700_000_000_000
  for (const item of [...machineSessions, ...workspaceSessions]) {
    const isWorkspace = workspaceSessions.includes(item)
    agents.sessions[item.id] = {
      ...agentSnapshot().session,
      id: item.id,
      workspaceId: isWorkspace ? "ws-alpha" : undefined,
      title: item.title,
      archiveState: item.archiveState ?? "active",
      lastMessageAt: new Date(timestamp -= 1000).toISOString(),
    }
  }

  await router.push(options.path ?? "/")
  wrapper = mount(AppSidebar, {
    attachTo: document.body,
    global: { plugins: [pinia, router, i18n] },
  })
  await flushPromises()
  return { wrapper, router, fleet, layout: useLayoutStore(), pins: usePinnedSessionsStore() }
}

function mockViewportMetrics(
  viewport: HTMLElement,
  target: HTMLElement,
  metrics: { scrollHeight: number; clientHeight: number; scrollTop?: number; targetOffsetTop: number; targetHeight?: number },
): void {
  const height = metrics.targetHeight ?? 32
  Object.defineProperties(viewport, {
    scrollHeight: { configurable: true, get: () => metrics.scrollHeight },
    clientHeight: { configurable: true, get: () => metrics.clientHeight },
    clientTop: { configurable: true, get: () => 0 },
  })
  viewport.scrollTop = metrics.scrollTop ?? 0
  vi.spyOn(viewport, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 260, metrics.clientHeight))
  vi.spyOn(target, "getBoundingClientRect").mockImplementation(() => new DOMRect(0, metrics.targetOffsetTop - viewport.scrollTop, 244, height))
}

afterEach(async () => {
  wrapper?.unmount()
  wrapper = undefined
  activeAccount?.dispose()
  activeAccount = undefined
  if (pinia) {
    disposePinia(pinia)
    pinia = undefined
  }
  useWorkspaceAgentMode().value = false
  window.localStorage.clear()
  i18n.global.locale.value = "en-US"
  vi.restoreAllMocks()
  await flushPromises()
})

test("renders the machines header refresh control as an icon button with accessible name, hover tooltip, locate button to its left, and intact add-machine button", async () => {
  i18n.global.locale.value = "zh-cmn-Hans-CN"
  useWorkspaceAgentMode().value = true
  const { central } = fakeCentral({ machines: [machineFixture("m1", "team-1", "Mac mini")] })
  activeAccount = createAccountSession(central)
  await flushPromises()
  const client: DeskfleetDesktopApi = {
    ...getClient(),
    platform: "darwin",
    localChannels: { open: vi.fn(), close: vi.fn(), send: vi.fn(), onEvent: vi.fn() },
  }
  const { wrapper } = await mountSidebar({ account: activeAccount, client })

  const locate = wrapper.get('button[aria-label="定位当前会话"]')
  const refresh = wrapper.get('button[aria-label="刷新"]')
  const addMachine = wrapper.get('button[aria-label="添加机器"]')
  const header = refresh.element.closest("div")?.parentElement
  expect(header?.querySelector("span")?.textContent).toBe("机器")

  const actions = Array.from(refresh.element.parentElement?.querySelectorAll("button") ?? [])
  expect(actions).toEqual([locate.element, refresh.element, addMachine.element])

  expect(refresh.text()).toBe("")
  expect(refresh.find('svg[aria-hidden="true"]').exists()).toBe(true)
  expect(refresh.classes()).toEqual(expect.arrayContaining(["ui-button-ghost", "h-7", "w-7"]))
  expect(addMachine.text()).toBe("")
  expect(addMachine.find('svg[aria-hidden="true"]').exists()).toBe(true)
  expect(addMachine.classes()).toEqual(expect.arrayContaining(["ui-button-ghost", "h-7", "w-7"]))

  vi.useFakeTimers()
  try {
    await refresh.trigger("pointermove", { pointerType: "mouse" })
    await vi.advanceTimersByTimeAsync(400)
    await flushPromises()
    expect(wrapper.get('[role="tooltip"]').text()).toBe("刷新")
  } finally {
    vi.useRealTimers()
  }

  expect(activeAccount.dialog.value).toBeUndefined()
  await addMachine.trigger("click")
  expect(activeAccount.dialog.value).toBe("add-machine")
})

test("preserves refresh click dispatch and catalogLoading disabled state without affecting the add-machine button", async () => {
  const { central } = fakeCentral({ machines: [machineFixture("m1", "team-1", "Mac mini")] })
  activeAccount = createAccountSession(central)
  await flushPromises()
  const refreshMachines = vi.spyOn(activeAccount, "refreshMachines").mockResolvedValue()
  const refreshCatalog = vi.fn()
  const runtime = { refreshCatalog, mount: vi.fn(() => () => {}) } as unknown as MachineRuntime
  const runtimes = {
    opened: shallowReactive(new Map([["m1", runtime]])),
    sidebarScrollTop: 0,
    sidebarFilter: createSidebarFilter(),
    sidebarOrder: createSidebarOrder(computed(() => "test")),
    sidebarPanel: createSidebarPanel(),
    open: vi.fn(() => runtime),
  } as unknown as MachineRuntimes

  const { wrapper, fleet } = await mountSidebar({ account: activeAccount, runtimes })
  const refreshLocal = vi.spyOn(fleet, "refreshLocal").mockResolvedValue()
  const refreshButton = () => wrapper.get('button[aria-label="Refresh"]')
  const addButton = () => wrapper.get('button[aria-label="Add machine"]')

  await refreshButton().trigger("click")
  expect(refreshCatalog).toHaveBeenCalledTimes(1)
  expect(refreshMachines).toHaveBeenCalledTimes(1)
  expect(refreshLocal).not.toHaveBeenCalled()

  fleet.catalogLoading = true
  await flushPromises()
  expect(refreshButton().attributes("aria-disabled")).toBe("true")
  expect(refreshButton().classes()).toContain("op-40")
  await refreshButton().trigger("click")
  expect(refreshCatalog).toHaveBeenCalledTimes(1)
  expect(refreshMachines).toHaveBeenCalledTimes(1)

  expect(addButton().attributes("aria-disabled")).toBeUndefined()
  await addButton().trigger("click")
  expect(activeAccount.dialog.value).toBe("add-machine")
})

test("refreshes the local catalog when no remote machine runtimes are mounted", async () => {
  const { wrapper, fleet } = await mountSidebar()
  const refreshLocal = vi.spyOn(fleet, "refreshLocal").mockResolvedValue()
  const refreshButton = wrapper.get('button[aria-label="Refresh"]')
  expect(refreshButton.text()).toBe("")
  expect(wrapper.find('button[aria-label="Add machine"]').exists()).toBe(false)

  await refreshButton.trigger("click")
  expect(refreshLocal).toHaveBeenCalledTimes(1)
})

test("renders multi-level sticky headers without top fade occlusion and places locate left of refresh", async () => {
  const { wrapper } = await setupFullSidebar({
    path: "/sessions/ws-1",
    machineSessions: [{ id: "chat-1", title: "Quick chat", archiveState: "active" }],
    workspaceSessions: [{ id: "ws-1", title: "Workspace chat", archiveState: "active" }],
  })

  // Machines, machine, and folder sticky headers sit directly inside their sections.
  const machinesSection = wrapper.get(".sidebar-machines-section")
  const machinesSticky = machinesSection.get(':scope > [data-sidebar-sticky="machines"]')
  expect(machinesSticky.classes()).toContain("sidebar-sticky-header")
  expect(machinesSticky.classes()).toContain("sidebar-sticky-machines")

  const machineGroup = wrapper.get("section.sidebar-machine-group")
  const machineSticky = machineGroup.get(':scope > [data-sidebar-sticky="machine"]')
  expect(machineSticky.classes()).toContain("sidebar-sticky-header")
  expect(machineSticky.classes()).toContain("sidebar-sticky-machine")

  const folderGroups = wrapper.findAll("li.sidebar-folder-group")
  expect(folderGroups).toHaveLength(2)
  for (const group of folderGroups) {
    const folderSticky = group.get(':scope > [data-sidebar-sticky="folder"]')
    expect(folderSticky.classes()).toContain("sidebar-sticky-header")
    expect(folderSticky.classes()).toContain("sidebar-sticky-folder")
  }

  // Bottom-only scroll fade keeps sticky headers at top: 0 crisp when scrolled.
  const viewport = wrapper.get<HTMLElement>("[data-sidebar-scroll-viewport]").element
  const mask = wrapper.get<HTMLElement>(".ui-scroll-mask").element
  Object.defineProperties(viewport, {
    scrollHeight: { configurable: true, get: () => 1200 },
    clientHeight: { configurable: true, get: () => 300 },
  })
  viewport.scrollTop = 180
  await wrapper.get("[data-sidebar-scroll-viewport]").trigger("scroll")
  expect(mask.style.getPropertyValue("--ui-scroll-fade-top")).toBe("0px")
  expect(mask.style.getPropertyValue("--ui-scroll-fade-bottom")).toBe("24px")

  // Locate button sits immediately to the left of the Machines refresh button.
  const locateBtn = wrapper.get<HTMLButtonElement>("[data-sidebar-locate-active]")
  const refreshBtn = wrapper.get<HTMLButtonElement>('button[aria-label="Refresh"]')
  expect(locateBtn.attributes("aria-label")).toBe("Locate active session")
  expect(locateBtn.attributes("aria-disabled")).toBeUndefined()
  expect(locateBtn.element.nextElementSibling).toBe(refreshBtn.element)
})

test("disables locate button when there is no active session in the sidebar", async () => {
  const { wrapper, router } = await setupFullSidebar({
    path: "/",
    workspaceSessions: [
      { id: "active-1", title: "Active chat", archiveState: "active" },
      { id: "archived-1", title: "Archived chat", archiveState: "archived" },
    ],
  })

  const locateBtn = wrapper.get("[data-sidebar-locate-active]")
  expect(locateBtn.attributes("aria-disabled")).toBe("true")

  await router.push("/sessions/archived-1")
  await flushPromises()
  expect(locateBtn.attributes("aria-disabled")).toBe("true")

  await router.push("/machines/local-daemon/control")
  await flushPromises()
  expect(locateBtn.attributes("aria-disabled")).toBe("true")

  await router.push("/sessions/active-1")
  await flushPromises()
  expect(locateBtn.attributes("aria-disabled")).toBeUndefined()
})

test("scrolls active session below sticky headers even on short viewports and highlights it", async () => {
  const { wrapper } = await setupFullSidebar({
    path: "/sessions/ws-1",
    workspaceSessions: [{ id: "ws-1", title: "Deep session", archiveState: "active" }],
  })

  const viewport = wrapper.get<HTMLElement>("[data-sidebar-scroll-viewport]").element
  const activeRow = wrapper.get<HTMLElement>('[data-sidebar-session-active="true"]').element
  mockViewportMetrics(viewport, activeRow, {
    scrollHeight: 2000,
    clientHeight: 140,
    scrollTop: 0,
    targetOffsetTop: 900,
  })

  await wrapper.get("[data-sidebar-locate-active]").trigger("click", { detail: 0 })
  await flushPromises()

  // Visual top within viewport must remain >= 100px (below the 92px machines + machine + folder sticky stack).
  const visualTop = 900 - viewport.scrollTop
  expect(visualTop).toBeGreaterThanOrEqual(100)
  expect(visualTop + 32).toBeLessThanOrEqual(140)
  expect(activeRow.dataset.sidebarLocated).toBe("true")
  expect(document.activeElement).toBe(activeRow.querySelector("a"))
})

test("expands collapsed machine, collapsed workspace folder, show-more list, and clears hiding filter when locating", async () => {
  const manySessions = Array.from({ length: 12 }, (_, index) => ({
    id: `ws-${index + 1}`,
    title: `Session ${index + 1}`,
    archiveState: "active" as const,
  }))
  const { wrapper, fleet, layout } = await setupFullSidebar({
    path: "/sessions/ws-12",
    workspaceSessions: manySessions,
  })

  // Collapse "Show less", collapse the workspace folder, collapse the machine, and switch filter to unread.
  await wrapper.findAll("button").find(b => b.text() === "Show less")!.trigger("click")
  expect(wrapper.find('[data-sidebar-session="ws-12"]').exists()).toBe(false)

  await wrapper.get('button[aria-label="Alpha"]').trigger("click")
  expect(wrapper.get('button[aria-label="Alpha"]').attributes("aria-expanded")).toBe("false")

  fleet.toggleMachine("local-daemon")
  await flushPromises()
  expect(wrapper.get('section[data-machine-id="local-daemon"]').attributes("data-state")).toBe("closed")

  layout.sidebarFilter.filter.value = "unread"
  await flushPromises()
  expect(wrapper.find('[data-sidebar-session="ws-12"]').exists()).toBe(false)

  // Clicking locate restores filter, expands machine + folder + show-more, and scrolls to ws-12.
  const viewport = wrapper.get<HTMLElement>("[data-sidebar-scroll-viewport]").element
  Object.defineProperties(viewport, {
    scrollHeight: { configurable: true, get: () => 2400 },
    clientHeight: { configurable: true, get: () => 400 },
    clientTop: { configurable: true, get: () => 0 },
  })
  viewport.scrollTop = 0
  vi.spyOn(viewport, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 260, 400))

  await wrapper.get("[data-sidebar-locate-active]").trigger("click")
  await flushPromises()

  expect(layout.sidebarFilter.filter.value).toBe("all")
  expect(wrapper.get('section[data-machine-id="local-daemon"]').attributes("data-state")).toBe("open")
  expect(wrapper.get('button[aria-label="Alpha"]').attributes("aria-expanded")).toBe("true")
  const located = wrapper.get<HTMLElement>('[data-sidebar-session="ws-12"][data-sidebar-session-active="true"]')
  expect(located.attributes("data-sidebar-located")).toBe("true")
})

test("locates an active pinned session cleanly", async () => {
  const { wrapper, pins } = await setupFullSidebar({
    path: "/sessions/ws-1",
    workspaceSessions: [{ id: "ws-1", title: "Pinned chat", archiveState: "active" }],
  })
  pins.pin("local-daemon", "ws-1", "Pinned chat")
  await flushPromises()

  const viewport = wrapper.get<HTMLElement>("[data-sidebar-scroll-viewport]").element
  const pinnedRow = wrapper.get<HTMLElement>('[data-pinned-session="ws-1"][data-sidebar-session-active="true"]').element
  mockViewportMetrics(viewport, pinnedRow, {
    scrollHeight: 1600,
    clientHeight: 360,
    scrollTop: 900,
    targetOffsetTop: 32,
  })

  await wrapper.get("[data-sidebar-locate-active]").trigger("click")
  await flushPromises()

  expect(viewport.scrollTop).toBe(0)
  expect(pinnedRow.dataset.sidebarLocated).toBe("true")
})

test("expands a collapsed Chat folder when locating an active machine-level session", async () => {
  const { wrapper } = await setupFullSidebar({
    path: "/sessions/chat-1",
    machineSessions: [{ id: "chat-1", title: "Quick chat", archiveState: "active" }],
    workspaceSessions: [],
  })

  const chatFolder = wrapper.get('button[aria-label="Chat"]')
  await chatFolder.trigger("click")
  expect(chatFolder.attributes("aria-expanded")).toBe("false")
  expect(wrapper.find('[data-sidebar-session="chat-1"]').exists()).toBe(false)

  await wrapper.get("[data-sidebar-locate-active]").trigger("click")
  await flushPromises()

  expect(chatFolder.attributes("aria-expanded")).toBe("true")
  expect(wrapper.get('[data-sidebar-session="chat-1"][data-sidebar-session-active="true"]').attributes("data-sidebar-located")).toBe("true")
})
