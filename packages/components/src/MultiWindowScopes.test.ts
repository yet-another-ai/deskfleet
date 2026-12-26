import { client as platformClient, configureClient, getClient } from "@deskfleet/client/platform"
import type { PortsApi } from "@deskfleet/client/ports"
import { peek } from "injeca"
import { DOMWrapper, flushPromises, mount, type VueWrapper } from "@vue/test-utils"
import { createPinia, disposePinia } from "pinia"
import { afterEach, beforeAll, beforeEach, expect, test, vi } from "vitest"
import App from "./App.vue"
import { accountSessionKey, createAccountSession } from "./composables/useAccountSession.ts"
import { platformClientKey } from "./composables/usePlatformClient.ts"
import { i18n } from "./i18n/index.ts"
import { router } from "./router/index.ts"
import { windowsSdkKey } from "./sdk/index.ts"
import { useAgentSessionsStore } from "./stores/agent-sessions.ts"
import { useFleetStore } from "./stores/fleet.ts"
import { usePinnedSessionsStore } from "./stores/pinned-sessions.ts"
import { useTerminalsStore } from "./stores/terminals.ts"
import { agentSnapshot } from "./test/agent.ts"
import { catalogFixture, sessionId, sessionWorktreeId, workspaceId } from "./test/catalog.ts"
import { fakeCentral, machineFixture } from "./test/central.ts"
import { createTestUiShell, type TestUiShellContext } from "./test/ui-shell.ts"

const mounted: Array<{ wrapper: VueWrapper; pinia: ReturnType<typeof createPinia>; shell?: TestUiShellContext; stopAccount?: () => void }> = []
const host = getClient()

beforeAll(async () => {
  await Promise.all([
    import("./views/SessionView.vue"),
    import("./views/RemoteControlView.vue"),
    import("./components/terminal/TerminalShellWindow.vue"),
  ])
})

beforeEach(() => {
  window.localStorage.clear()
  window.sessionStorage.clear()
  vi.spyOn(platformClient.catalog, "list").mockResolvedValue(catalogFixture())
  vi.spyOn(platformClient.desktop, "target").mockResolvedValue({ id: "local-daemon", name: "test-host", online: true, desktop: true })
})

afterEach(async () => {
  for (const item of mounted.splice(0)) {
    item.wrapper.unmount()
    item.stopAccount?.()
    disposePinia(item.pinia)
    await item.shell?.dispose()
  }
  await router.replace("/")
  window.location.hash = ""
  vi.restoreAllMocks()
  configureClient(host)
  i18n.global.locale.value = "en-US"
})

async function mountAppAt(
  path: string,
  options: {
    pinia?: ReturnType<typeof createPinia>
    provide?: Record<PropertyKey, unknown>
    withShell?: boolean
  } = {},
) {
  const pinia = options.pinia ?? createPinia()
  window.location.hash = `#${path}`
  await router.replace(path)
  let shell: TestUiShellContext | undefined
  const defaultPorts: PortsApi = { start: vi.fn(), stop: vi.fn(), list: vi.fn(async () => []) }
  if (options.withShell) {
    shell = await createTestUiShell({
      api: { ...getClient(), platform: "darwin" },
      ports: defaultPorts,
    })
  }
  const wrapper = mount(App, {
    attachTo: document.body,
    global: {
      plugins: [pinia, router, i18n],
      provide: {
        ...(shell ? { ...shell.provide, [platformClientKey as symbol]: { ...getClient(), platform: "darwin" } } : {}),
        ...(options.provide ?? {}),
      },
      stubs: {
        LiveTerminal: { props: ["terminalId"], template: '<div data-terminal :data-id="terminalId" />' },
        SessionWebPreviewPanel: {
          props: ["sessionId", "initialUrl"],
          template: '<div data-session-web-preview :data-url="initialUrl ?? \'\'" />',
        },
      },
    },
  })
  mounted.push({ wrapper, pinia, shell })
  await flushPromises()
  return { wrapper, pinia, shell }
}

function hydrateSession(pinia: ReturnType<typeof createPinia>, id = sessionId, wsId: string | undefined = workspaceId, title = "Inspect flow"): void {
  const agents = useAgentSessionsStore(pinia)
  const snapshot = agentSnapshot()
  snapshot.session = { ...snapshot.session, id, workspaceId: wsId, title }
  agents.sessions[id] = snapshot.session
  agents.views[id] = { snapshot, events: [], loading: false, error: null, historySeq: "0", snapshotSeq: "0" }
  vi.spyOn(agents, "open").mockResolvedValue()
  vi.spyOn(agents, "refresh").mockResolvedValue()
}

test("Remote Control page opens in a new window directly from right-clicking the sidebar remote icon without switching routes", async () => {
  configureClient({ ...host, platform: "darwin" })
  const openSpy = vi.spyOn(window, "open").mockReturnValue(null)
  const { wrapper } = await mountAppAt("/")

  // 1. Right-click the remote/local control icon on the sidebar machine row without navigating away from "/"
  await wrapper.get('aside section[data-machine-id="local-daemon"] [data-machine-control-trigger] a').trigger("contextmenu", { button: 2, clientX: 180, clientY: 32 })
  await flushPromises()
  const page = new DOMWrapper(document.body)
  expect(page.find('[data-machine-action="open-in-new-window"]').exists()).toBe(false)
  await page.get('[data-machine-control-action="open-in-new-window"]').trigger("click")
  await flushPromises()

  const expectedControlUrl = `${window.location.origin}${window.location.pathname}#/machines/local-daemon/control?window=chromeless&machine=local-daemon`
  expect(openSpy).toHaveBeenCalledExactlyOnceWith(expectedControlUrl, "_blank", "popup,width=1120,height=780")
  expect(router.currentRoute.value.fullPath).toBe("/")
  wrapper.unmount()

  // 2. Standalone chromeless Remote Control window hides sidebar and keeps clean header without inline popout button
  const standalone = await mountAppAt("/machines/local-daemon/control?window=chromeless&machine=local-daemon")
  expect(standalone.wrapper.find("aside [data-sidebar-scroll-area]").exists()).toBe(false)
  expect(standalone.wrapper.find("[data-machine-control-header]").exists()).toBe(true)
  expect(standalone.wrapper.find('[data-machine-control-header] [data-machine-control-action="open-in-new-window"]').exists()).toBe(false)
})

test("Machine-level new window keeps a pure machine-scoped sidebar with only that machine's workspaces, sessions, and pins", async () => {
  configureClient({ ...host, platform: "darwin" })
  const openSpy = vi.spyOn(window, "open").mockReturnValue(null)
  // Even if main window collapsed its sidebar, scoped machine window opens with sidebar visible.
  window.localStorage.setItem("deskfleet.sidebar-open", "false")

  const fake = fakeCentral({
    teams: [{ id: "team-1", name: "Core", role: "owner" }, { id: "team-2", name: "Other", role: "member" }],
    machines: [
      machineFixture("101", "team-1", "mac-studio", true),
      machineFixture("102", "team-1", "linux-builder", true),
    ],
  })

  // Launch trigger check in normal multi-machine view
  const mainAccount = createAccountSession(fake.central)
  await flushPromises()
  const mainPinia = createPinia()
  window.localStorage.setItem("deskfleet.sidebar-open", "true")
  const mainMount = await mountAppAt("/", {
    pinia: mainPinia,
    provide: { [accountSessionKey as symbol]: mainAccount },
  })
  mounted.at(-1)!.stopAccount = mainAccount.dispose
  await vi.waitFor(() => {
    expect(mainMount.wrapper.find('aside section[data-machine-id="101"]').exists()).toBe(true)
    expect(mainMount.wrapper.find('aside section[data-machine-id="102"]').exists()).toBe(true)
  })
  await mainMount.wrapper.get('aside section[data-machine-id="102"] [data-sidebar-sticky="machine"] button').trigger("contextmenu", { button: 2, clientX: 20, clientY: 20 })
  await flushPromises()
  await new DOMWrapper(document.body).get('[data-machine-action="open-in-new-window"]').trigger("click")
  await flushPromises()
  expect(openSpy).toHaveBeenCalledWith(
    `${window.location.origin}${window.location.pathname}#/?window=machine&team=team-1&machine=102`,
    "_blank",
    "popup,width=1280,height=820",
  )
  mainMount.wrapper.unmount()

  // Mount the Machine-scoped window for machine 102
  window.localStorage.setItem("deskfleet.sidebar-open", "false")
  window.location.hash = "#/?window=machine&machine=102&team=team-1"
  await router.replace("/?window=machine&machine=102&team=team-1")
  const scopedAccount = createAccountSession(fake.central)
  await flushPromises()
  const scopedPinia = createPinia()
  const scoped = await mountAppAt("/?window=machine&machine=102&team=team-1", {
    pinia: scopedPinia,
    provide: { [accountSessionKey as symbol]: scopedAccount },
  })
  mounted.at(-1)!.stopAccount = scopedAccount.dispose
  const pins = usePinnedSessionsStore(scopedPinia)
  pins.pin("101", "s-101", "Pinned on 101")
  pins.pin("102", "s-102", "Pinned on 102")
  await flushPromises()

  expect(scoped.wrapper.find("aside [data-sidebar-scroll-area]").exists()).toBe(true)
  expect(scoped.wrapper.find('aside section[data-machine-id="102"]').exists()).toBe(true)
  expect(scoped.wrapper.find('aside section[data-machine-id="101"]').exists()).toBe(false)
  // Top cross-machine navigation tabs and Add Machine button are hidden
  expect(scoped.wrapper.find("[data-sidebar-tab]").exists()).toBe(false)
  expect(scoped.wrapper.find('button[aria-label="Add machine"]').exists()).toBe(false)
  // Pinned sessions only show machine 102
  expect(scoped.wrapper.find('[data-pinned-machine="102"]').exists()).toBe(true)
  expect(scoped.wrapper.find('[data-pinned-machine="101"]').exists()).toBe(false)
})

test("Workspace-level new window shows only the target workspace in the sidebar and targets it for new sessions", async () => {
  configureClient({ ...host, platform: "darwin" })
  const snapshot = catalogFixture()
  snapshot.workspaces.push({
    id: "ws-notes",
    name: "notes",
    worktrees: [
      { id: "wt-notes", workspaceId: "ws-notes", directories: [{ path: "/notes" }] },
      { id: "wt-notes-s", workspaceId: "ws-notes", sessionId: "s-notes", directories: [{ path: "/notes" }] },
    ],
  })
  snapshot.sessions.push(
    { id: "wt-unassigned", sessionId: "s-unassigned", directories: [{ path: "/tmp" }] },
  )
  snapshot.sessionIds = [sessionId, "s-notes", "s-unassigned"]
  vi.spyOn(platformClient.catalog, "list").mockResolvedValue(snapshot)

  const pinia = createPinia()
  hydrateSession(pinia, sessionId, workspaceId, "Storefront session")
  hydrateSession(pinia, "s-notes", "ws-notes", "Notes session")
  hydrateSession(pinia, "s-unassigned", undefined, "Loose chat")
  const pins = usePinnedSessionsStore(pinia)
  pins.pin("local-daemon", sessionId, "Storefront session")
  pins.pin("local-daemon", "s-notes", "Notes session")

  const { wrapper } = await mountAppAt("/?window=workspace&machine=local-daemon&workspaceId=ws-notes", { pinia })
  const fleet = useFleetStore(pinia)

  expect(wrapper.find("aside [data-sidebar-scroll-area]").exists()).toBe(true)
  expect(wrapper.find('aside [data-workspace-id="ws-notes"]').exists()).toBe(true)
  expect(wrapper.find(`aside [data-workspace-id="${workspaceId}"]`).exists()).toBe(false)
  expect(wrapper.find('aside [data-sidebar-session="s-unassigned"]').exists()).toBe(false)
  expect(wrapper.find("[data-sidebar-tab]").exists()).toBe(false)
  // Pinned sessions filter to only ws-notes
  expect(wrapper.find('[data-pinned-session="s-notes"]').exists()).toBe(true)
  expect(wrapper.find(`[data-pinned-session="${sessionId}"]`).exists()).toBe(false)
  expect(fleet.targetWorkspaceId).toBe("ws-notes")
})

test("Dockview tabs pop out into single-tab Dockview windows, collapsing removable/companion tabs and migrating terminals without hangup", async () => {
  configureClient({ ...host, platform: "darwin" })
  const openSpy = vi.spyOn(window, "open").mockReturnValue(null)

  const shells = [
    { id: "t-1", title: "Server shell", cwd: "/code/web", cols: 80, rows: 24, status: "running" as const, worktreeId: sessionWorktreeId },
    { id: "t-2", title: "Watcher shell", cwd: "/code/web", cols: 80, rows: 24, status: "running" as const, worktreeId: sessionWorktreeId },
  ]
  vi.spyOn(platformClient.terminal, "list").mockResolvedValue(shells)

  const pinia = createPinia()
  hydrateSession(pinia, sessionId, workspaceId, "Dockview popout")
  const terminals = useTerminalsStore(pinia)
  const hangupSpy = vi.spyOn(terminals, "hangup").mockResolvedValue()

  const source = await mountAppAt(`/sessions/${sessionId}`, { pinia, withShell: true })
  const page = new DOMWrapper(document.body)

  // Open a web-preview custom plugin tab as well
  const windowsSdk = peek(source.shell!.uiShell.container, windowsSdkKey)
  expect(windowsSdk.kind).toBe("resolved")
  if (windowsSdk.kind === "resolved") {
    expect(windowsSdk.value.openWindow({
      windowId: "web-preview",
      target: { sessionId },
      params: { url: "http://localhost:5173/dashboard" },
    })).toBe(true)
  }
  await flushPromises()

  const webPreviewTabEl = source.wrapper.findAll("[data-window-tab-id]").find(el =>
    el.attributes("data-window-tab-id")?.startsWith("web-preview:"),
  )!
  expect(webPreviewTabEl).toBeTruthy()
  const webPreviewPanelId = webPreviewTabEl.attributes("data-window-tab-id")!

  // 1. Pop out permanent `chat` tab -> stays open in source window
  await source.wrapper.get('[data-window-tab-id="chat"]').trigger("contextmenu", { button: 2, clientX: 20, clientY: 20 })
  await flushPromises()
  await page.get('[data-tab-action="open-in-new-window"]').trigger("click")
  await flushPromises()
  expect(source.wrapper.find('[data-window-tab-id="chat"]').exists()).toBe(true)
  expect(openSpy).toHaveBeenLastCalledWith(
    expect.stringContaining(`#/sessions/${sessionId}?window=chromeless`),
    "_blank",
    "popup,width=1120,height=780",
  )
  expect(openSpy.mock.calls.at(-1)![0]).toContain("panel=chat")

  // 2. Pop out companion `changes` tab -> collapses from visible companion group in source window
  await source.wrapper.get('[data-window-tab-id="changes"]').trigger("contextmenu", { button: 2, clientX: 120, clientY: 20 })
  await flushPromises()
  await page.get('[data-tab-action="open-in-new-window"]').trigger("click")
  await flushPromises()
  expect(openSpy.mock.calls.at(-1)![0]).toContain("panel=changes")

  // 3. Pop out interactive terminal `terminal:t-1` -> detaches from source Dockview WITHOUT calling hangup, and stays re-attachable from `+`
  await source.wrapper.get('[data-window-tab-id="terminal:t-1"]').trigger("contextmenu", { button: 2, clientX: 80, clientY: 20 })
  await flushPromises()
  await page.get('[data-tab-action="open-in-new-window"]').trigger("click")
  await flushPromises()
  expect(hangupSpy).not.toHaveBeenCalled()
  expect(source.wrapper.find('[data-window-tab-id="terminal:t-1"]').exists()).toBe(false)
  expect(source.wrapper.find('[data-window-tab-id="terminal:t-2"]').exists()).toBe(true)
  const terminalPopoutUrl = openSpy.mock.calls.at(-1)![0] as string
  expect(terminalPopoutUrl).toContain("panel=terminal%3At-1")

  // Detached terminal remains available in `+` menu to re-attach without spawning a new PTY
  await source.wrapper.get('button[aria-label="Add window"]').trigger("click")
  await flushPromises()
  expect(page.find('[data-window-type="reattach-terminal:t-1"]').exists()).toBe(true)
  await page.get('[role="menu"]').trigger("keydown", { key: "Escape" })
  await flushPromises()

  // 4. Pop out dynamic plugin tab `web-preview:*` -> removes from source and encodes inline addressable `panelState` in URL
  await source.wrapper.get(`[data-window-tab-id="${webPreviewPanelId}"]`).trigger("contextmenu", { button: 2, clientX: 140, clientY: 20 })
  await flushPromises()
  await page.get('[data-tab-action="open-in-new-window"]').trigger("click")
  await flushPromises()
  expect(source.wrapper.find(`[data-window-tab-id="${webPreviewPanelId}"]`).exists()).toBe(false)
  const webPreviewPopoutUrl = openSpy.mock.calls.at(-1)![0] as string
  const webPreviewHash = new URL(webPreviewPopoutUrl).hash
  expect(webPreviewHash).toContain("window=chromeless")
  expect(webPreviewHash).toContain("panelState=")
  source.wrapper.unmount()

  // 5. Mount the popped-out `web-preview` window: no sidebar, ONLY the popped-out tab is open initially, and `+` menu remains available
  const childPinia = createPinia()
  hydrateSession(childPinia, sessionId, workspaceId, "Dockview popout")
  const childTerminals = useTerminalsStore(childPinia)
  childTerminals.loaded = true
  childTerminals.sessions = shells
  const child = await mountAppAt(webPreviewHash.slice(1), { pinia: childPinia, withShell: true })
  expect(child.wrapper.find("aside [data-sidebar-scroll-area]").exists()).toBe(false)
  expect(child.wrapper.findAll("[data-window-tab-id]").map(el => el.attributes("data-window-tab-id"))).toEqual([webPreviewPanelId])
  expect(child.wrapper.get("[data-session-web-preview]").attributes("data-url")).toBe("http://localhost:5173/dashboard")

  // Clicking `+` ("Add window") in the single-tab popout window allows adding companion panels (e.g. Chat / Changes)
  await child.wrapper.get('button[aria-label="Add window"]').trigger("click")
  await flushPromises()
  const addItems = new DOMWrapper(document.body).findAll('[role="menuitem"]').map(item => item.attributes("data-window-type"))
  expect(addItems).toContain("chat")
  expect(addItems).toContain("changes")
  await new DOMWrapper(document.body).get('[data-window-type="changes"]').trigger("click")
  await flushPromises()
  expect(child.wrapper.find('[data-window-tab-id="changes"]').exists()).toBe(true)
  child.wrapper.unmount()

  // 6. Popped-out terminal window uses the 768px compact breakpoint: keeps Dockview at 990px and enters compact below 768px
  let width = 990
  const matchesWidth = (query: string) => {
    const max = query.match(/max-width:\s*([\d.]+)px/u)
    return max ? width <= Number(max[1]) : false
  }
  const queries: (EventTarget & { matches: boolean; media: string })[] = []
  vi.spyOn(window, "matchMedia").mockImplementation(query => {
    const media = Object.assign(new EventTarget(), { matches: matchesWidth(query), media: query })
    queries.push(media)
    return media as MediaQueryList
  })
  const setWidth = (value: number) => {
    width = value
    for (const media of queries) {
      media.matches = matchesWidth(media.media)
      media.dispatchEvent(Object.assign(new Event("change"), { matches: media.matches }))
    }
  }
  const terminalHash = new URL(terminalPopoutUrl).hash
  const terminalPinia = createPinia()
  hydrateSession(terminalPinia, sessionId, workspaceId, "Dockview popout")
  const poppedTerminals = useTerminalsStore(terminalPinia)
  poppedTerminals.loaded = true
  poppedTerminals.sessions = shells
  const poppedTerminal = await mountAppAt(terminalHash.slice(1), { pinia: terminalPinia, withShell: true })
  expect(poppedTerminal.wrapper.find("[data-mobile-windows]").exists()).toBe(false)
  expect(poppedTerminal.wrapper.find(".deskfleet-windows").exists()).toBe(true)
  expect(poppedTerminal.wrapper.findAll("[data-window-tab-id]").map(el => el.attributes("data-window-tab-id"))).toEqual(["terminal:t-1"])
  expect(poppedTerminal.wrapper.find('button[aria-label="Add window"]').exists()).toBe(true)
  expect(poppedTerminal.wrapper.find('[data-terminal][data-id="t-1"]').exists()).toBe(true)

  setWidth(640)
  await flushPromises()
  expect(poppedTerminal.wrapper.find("[data-mobile-windows]").exists()).toBe(true)
  expect(poppedTerminal.wrapper.find(".deskfleet-windows").exists()).toBe(false)
})
