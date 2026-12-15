import { client as platformClient } from "@deskfleet/client/platform"
import { DOMWrapper, flushPromises, mount, type VueWrapper } from "@vue/test-utils"
import { DockviewVue, type DockviewApi, type DockviewReadyEvent } from "dockview-vue"
import { createPinia, disposePinia, setActivePinia } from "pinia"
import { defineComponent, reactive, ref } from "vue"
import { createMemoryHistory, createRouter, type LocationQueryRaw } from "vue-router"
import { afterEach, expect, test, vi } from "vitest"
import type { FilesApi } from "@deskfleet/client/files"
import type { PortsApi } from "@deskfleet/client/ports"
import type { TerminalSummary } from "@deskfleet/client/terminal"
import { i18n } from "../i18n/index.ts"
import { selectOption } from "../test/controls.ts"
import { useRouteWorktree } from "../composables/useRouteWorktree.ts"
import { accountSessionKey } from "../composables/account-session-context.ts"
import { useFleetStore } from "../stores/fleet.ts"
import { useLayoutStore } from "../stores/layout.ts"
import { useTerminalsStore } from "../stores/terminals.ts"
import { deferred, mockDesktopApi, stubWebRtc, TestPeer } from "../test/desktop-media.ts"
import { createTestUiShell } from "../test/ui-shell.ts"
import RemoteControlView from "./RemoteControlView.vue"

const LiveTerminalStub = defineComponent({
  name: "LiveTerminal",
  props: ["terminalId", "readOnly"],
  template: '<div data-tool="terminal" :data-terminal-id="terminalId" />',
})
const DesktopStub = defineComponent({
  name: "DesktopView",
  props: ["machineId", "visible", "initialDisplayId", "autoConnect"],
  template: '<div data-tool="desktop" :data-visible="String(visible)" />',
})
const FilesStub = defineComponent({ name: "FileTransferPanel", props: ["api", "target", "machineName"], template: '<div data-tool="files" />' })
const SystemStub = defineComponent({ name: "SystemStatusPanel", props: ["machineId", "machineName", "online", "active"], template: '<div data-tool="system" />' })
const PortsStub = defineComponent({ name: "PortForwardPanel", props: ["api", "target", "machineName", "online", "active"], template: '<div data-tool="ports" />' })
const WebPreviewStub = defineComponent({
  name: "SessionWebPreviewPanel",
  props: ["sessionId", "machineId", "initialUrl"],
  emits: ["change"],
  template: '<div data-tool="web-preview" :data-machine-id="machineId ?? \'\'" :data-url="initialUrl ?? \'\'" />',
})
const shell: TerminalSummary = { id: "shell", title: "zsh", cwd: "/workspace", cols: 80, rows: 24, status: "running" }

const originalFiles = platformClient.files
const originalDesktop = platformClient.desktop
const originalTarget = platformClient.target
const originalPlatform = platformClient.platform
const originalMobile = platformClient.mobile
const cleanup: (() => void | Promise<void>)[] = []

afterEach(async () => {
  for (const stop of cleanup.splice(0)) await stop()
  window.localStorage.clear()
  platformClient.files = originalFiles
  platformClient.desktop = originalDesktop
  platformClient.target = originalTarget
  platformClient.platform = originalPlatform
  platformClient.mobile = originalMobile
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

interface SetupOptions {
  local?: boolean
  desktop?: boolean
  machineId?: string
  query?: LocationQueryRaw
  sessions?: TerminalSummary[]
  realDesktop?: boolean
  legacyDesktop?: boolean
  ports?: boolean
  platform?: typeof platformClient.platform
  mobile?: boolean
  account?: boolean
  compact?: boolean
}

async function setup(options: SetupOptions = {}) {
  // Preload async chunks so ready assertions settle deterministically.
  await import("../components/terminal/TerminalShellWindow.vue")
  if (options.realDesktop) await import("./DesktopView.vue")

  if (options.compact) {
    vi.spyOn(window, "matchMedia").mockImplementation(query => Object.assign(new EventTarget(), {
      matches: query.includes("max-width") || query.includes("prefers-reduced-motion"),
      media: query,
    }) as MediaQueryList)
  }

  const ports: PortsApi = { list: vi.fn(async () => []), start: vi.fn(async () => { throw new Error("Unexpected forwarding") }), stop: vi.fn(async () => {}) }
  platformClient.platform = options.platform ?? originalPlatform
  platformClient.mobile = options.mobile
  const testShell = await createTestUiShell({
    api: platformClient,
    ...(options.ports ? { ports } : {}),
  })
  const accountMachines = ref([{ id: "local-daemon", teamId: "team-1" }, { id: "other", teamId: "team-1" }])
  const files: FilesApi = {
    list: vi.fn(async () => { throw new Error("Unexpected file listing") }),
    chooseLocalDirectory: vi.fn(async () => null), enqueue: vi.fn(async () => "transfer"), transfers: vi.fn(async () => []),
    cancel: vi.fn(async () => {}), retry: vi.fn(async () => {}), onChanged: vi.fn(() => () => {}),
    resolveResource: vi.fn(async () => { throw new Error("Unexpected resource resolution") }),
    readResource: vi.fn(async () => { throw new Error("Unexpected resource read") }), saveResource: vi.fn(async () => null),
  }
  platformClient.files = files
  platformClient.target = reactive({ id: "local-daemon", local: options.local ?? false })
  const pinia = createPinia()
  setActivePinia(pinia)
  const fleet = useFleetStore()
  const terminals = useTerminalsStore()
  fleet.localDesktopTarget.desktop = options.desktop ?? false
  fleet.localDesktopTarget.online = true
  const other = { id: "other", name: "Other machine", local: false, online: true, desktop: false, terminals: [], sessions: [], workspaces: [] }
  const findMachine = fleet.findMachine
  vi.spyOn(fleet, "findMachine").mockImplementation(id => id === other.id ? other : findMachine(id))
  terminals.loaded = true
  terminals.sessions = options.sessions ?? [shell]
  const create = vi.spyOn(terminals, "create")
  const router = createRouter({ history: createMemoryHistory(), routes: [{
    path: "/machines/:machineId/control", name: "machine-control", component: RemoteControlView, props: true,
  }, {
    path: "/machines/:machineId/desktop", name: "machine-desktop",
    redirect: to => ({ name: "machine-control", params: { machineId: to.params.machineId }, query: { tab: "desktop" } }),
  }] })
  await router.push({ name: options.legacyDesktop ? "machine-desktop" : "machine-control", params: { machineId: options.machineId ?? fleet.targetId }, query: options.query })
  const host = defineComponent({ setup: () => ({ worktree: useRouteWorktree() }), template: "<main class='flex h-full flex-col'><RouterView /></main>" })
  const wrapper = mount(host, {
    attachTo: document.body,
    global: {
      plugins: [pinia, router, i18n],
      provide: {
        ...testShell.provide,
        ...(options.ports && options.account !== false ? { [accountSessionKey as symbol]: { machines: accountMachines } } : {}),
      },
      stubs: {
        LiveTerminal: LiveTerminalStub,
        DesktopView: options.realDesktop ? false : DesktopStub,
        FileTransferPanel: FilesStub,
        SystemStatusPanel: SystemStub,
        PortForwardPanel: PortsStub,
        SessionWebPreviewPanel: WebPreviewStub,
        WindowToolbar: true,
      },
    },
  })
  cleanup.push(async () => { wrapper.unmount(); disposePinia(pinia); await testShell.dispose() })
  await flushPromises()
  return { wrapper, router, fleet, terminals, files, create, ports, accountMachines, pinia }
}

function dockApi(wrapper: VueWrapper): DockviewApi {
  const dock = wrapper.getComponent(DockviewVue)
  const events = dock.emitted("ready")!
  return (events.at(-1)![0] as DockviewReadyEvent).api
}

function tabIds(wrapper: VueWrapper): string[] {
  return wrapper.findAll("[data-window-tab-id]").map(tab => tab.attributes("data-window-tab-id")!)
}

async function selectPanel(wrapper: VueWrapper, id: string): Promise<void> {
  dockApi(wrapper).getPanel(id)!.api.setActive()
  await flushPromises()
}

function mockDesktop() {
  stubWebRtc()
  const mock = mockDesktopApi()
  platformClient.desktop = mock.api
  vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue()
  const sources = new WeakMap<HTMLMediaElement, MediaProvider | null>()
  vi.spyOn(HTMLMediaElement.prototype, "srcObject", "set").mockImplementation(function (this: HTMLMediaElement, value) {
    sources.set(this, value)
  })
  vi.spyOn(HTMLMediaElement.prototype, "srcObject", "get").mockImplementation(function (this: HTMLMediaElement) {
    return sources.get(this) ?? null
  })
  return mock
}

function connectButton(wrapper: VueWrapper) {
  return wrapper.findAll("[data-desktop-stage] button").find(button => button.text() === "Connect")!
}

test("a headless machine seeds permanent unclosable tools and defaults to its machine shell without mounting other tools", async () => {
  const { wrapper, fleet, create } = await setup()
  const api = dockApi(wrapper)
  expect(wrapper.get("[data-window-toolbar-group] [data-machine-control-header]").text()).toContain(fleet.localDesktopTarget.name)
  expect(tabIds(wrapper)).toEqual(["desktop", "files", "system", `terminal:${shell.id}`])
  expect(api.activePanel?.id).toBe(`terminal:${shell.id}`)
  for (const permanentId of ["desktop", "files", "system"]) {
    expect(wrapper.get(`[data-window-tab-id="${permanentId}"]`).find("button").exists()).toBe(false)
  }
  expect(wrapper.get(`[data-window-tab-id="terminal:${shell.id}"]`).find('button[aria-label="Close Shell 1"]').exists()).toBe(true)
  expect(wrapper.findComponent(LiveTerminalStub).props("terminalId")).toBe(shell.id)
  expect(wrapper.findComponent(DesktopStub).exists()).toBe(false)
  expect(wrapper.findComponent(FilesStub).exists()).toBe(false)
  expect(wrapper.findComponent(SystemStub).exists()).toBe(false)
  expect(create).not.toHaveBeenCalled()
})

test.each([
  { name: "the default route" },
  { name: "a desktop query", query: { tab: "desktop" } },
  { name: "the legacy desktop route", legacyDesktop: true },
])("the local machine hides Desktop and opens the machine shell through $name", async options => {
  const { api } = mockDesktop()
  const { wrapper } = await setup({ ...options, local: true, desktop: true, realDesktop: true })
  expect(wrapper.get("[data-machine-control-header]").text()).toContain("Local control")
  expect(tabIds(wrapper)).toEqual(["files", "system", `terminal:${shell.id}`])
  expect(dockApi(wrapper).activePanel?.id).toBe(`terminal:${shell.id}`)
  expect(wrapper.getComponent(LiveTerminalStub).props("terminalId")).toBe(shell.id)
  expect(wrapper.find("[data-desktop-stage]").exists()).toBe(false)
  expect(api.target).not.toHaveBeenCalled()
  expect(api.capabilities).not.toHaveBeenCalled()
  expect(api.offer).not.toHaveBeenCalled()
})

test("the local machine retains File transfer, System status, and machine shell windows", async () => {
  const { wrapper, fleet } = await setup({ local: true, desktop: true, query: { tab: "terminal", terminal: shell.id } })
  const terminal = wrapper.getComponent(LiveTerminalStub)
  expect(terminal.props("terminalId")).toBe(shell.id)
  await selectPanel(wrapper, "files")
  expect(wrapper.getComponent(FilesStub).isVisible()).toBe(true)
  await selectPanel(wrapper, "system")
  expect(wrapper.getComponent(SystemStub).props()).toMatchObject({ machineId: fleet.targetId, active: true, online: true })
  await selectPanel(wrapper, `terminal:${shell.id}`)
  expect(wrapper.getComponent(LiveTerminalStub).vm).toBe(terminal.vm)
  expect(terminal.isVisible()).toBe(true)
  expect(wrapper.findComponent(DesktopStub).exists()).toBe(false)
})

test("recognizing the current target as local removes its visited Desktop and selects the machine shell", async () => {
  const { wrapper } = await setup({ desktop: true, query: { tab: "desktop" } })
  expect(wrapper.findComponent(DesktopStub).exists()).toBe(true)
  platformClient.target!.local = true
  await flushPromises()
  expect(wrapper.findComponent(DesktopStub).exists()).toBe(false)
  expect(tabIds(wrapper)).toEqual(["files", "system", `terminal:${shell.id}`])
  expect(dockApi(wrapper).activePanel?.id).toBe(`terminal:${shell.id}`)
  await vi.waitFor(() => expect(wrapper.getComponent(LiveTerminalStub).isVisible()).toBe(true))
})

test("tools mount only when first visited and keep the same instances across window tab switches", async () => {
  const { wrapper, files } = await setup({ desktop: true })
  const desktop = wrapper.getComponent(DesktopStub).vm
  expect(wrapper.findComponent(LiveTerminalStub).exists()).toBe(false)
  expect(wrapper.findComponent(FilesStub).exists()).toBe(false)
  await selectPanel(wrapper, `terminal:${shell.id}`)
  const terminal = wrapper.getComponent(LiveTerminalStub).vm
  expect(wrapper.getComponent(DesktopStub).isVisible()).toBe(false)
  expect(wrapper.findComponent(FilesStub).exists()).toBe(false)
  await selectPanel(wrapper, "files")
  const filePanel = wrapper.getComponent(FilesStub)
  const fileInstance = filePanel.vm
  expect(filePanel.props("api")).toBe(files)
  expect(filePanel.props("target")).toEqual({ kind: "local" })
  await selectPanel(wrapper, "desktop")
  expect(wrapper.getComponent(DesktopStub).vm).toBe(desktop)
  expect(wrapper.getComponent(DesktopStub).isVisible()).toBe(true)
  await selectPanel(wrapper, `terminal:${shell.id}`)
  expect(wrapper.getComponent(LiveTerminalStub).vm).toBe(terminal)
  await selectPanel(wrapper, "files")
  expect(wrapper.getComponent(FilesStub).vm).toBe(fileInstance)
  expect(wrapper.getComponent(FilesStub).isVisible()).toBe(true)
})

test.each([
  { panel: `terminal:${shell.id}`, name: "Terminal" },
  { panel: "files", name: "Files" },
  { panel: "system", name: "System status" },
])(
  "switching to $name in the same group disconnects Desktop and returning preserves settings until manually reconnecting",
  async ({ panel }) => {
    const { api, listeners } = mockDesktop()
    const { wrapper } = await setup({ desktop: true, realDesktop: true })
    await vi.waitFor(() => expect(wrapper.find("[data-desktop-stage]").exists()).toBe(true))
    await flushPromises()
    await wrapper.get('[aria-label="Stream settings"]').trigger("click"); await flushPromises()
    await selectOption(wrapper, '[role="combobox"][aria-label="Display"]', "Display 2 · 2560 × 1440")
    await wrapper.get('[aria-label="Stream settings"]').trigger("click"); await flushPromises()
    await connectButton(wrapper).trigger("click")
    await flushPromises()
    const peer = TestPeer.instances[0]!
    const track = { stop: vi.fn() } as unknown as MediaStreamTrack
    peer.ontrack?.({ track })
    peer.changeState("connected")
    peer.input.ready()
    await flushPromises()
    const video = wrapper.get("video")
    const element = video.element as HTMLVideoElement
    expect(element.srcObject).not.toBeNull()
    await video.trigger("keydown", { code: "ControlLeft" })
    expect(JSON.parse(peer.input.send.mock.lastCall![0])).toEqual({
      type: "input", epoch: 1, event: { type: "key", code: "ControlLeft", pressed: true, repeat: false },
    })

    await selectPanel(wrapper, panel)
    expect(api.close).toHaveBeenCalledExactlyOnceWith(api.offer.mock.calls[0]![0].sessionId)
    expect(peer.close).toHaveBeenCalledOnce()
    expect(track.stop).toHaveBeenCalledOnce()
    expect(JSON.parse(peer.input.send.mock.lastCall![0])).toEqual({ type: "input", epoch: 2, event: { type: "releaseAll" } })
    expect(peer.input.close).toHaveBeenCalledOnce()
    expect(listeners.size).toBe(0)
    expect(element.srcObject).toBeNull()
    expect(video.isVisible()).toBe(false)

    await selectPanel(wrapper, "desktop")
    expect(wrapper.get("video").element).toBe(element)
    await wrapper.get('[aria-label="Stream settings"]').trigger("click"); await flushPromises()
    expect(wrapper.get('[role="combobox"][aria-label="Display"]').text()).toContain("Display 2")
    expect(wrapper.get('[role="checkbox"]').attributes("aria-checked")).toBe("true")
    expect(wrapper.get("[data-desktop-control]").attributes("aria-checked")).toBe("true")
    await wrapper.get('[aria-label="Stream settings"]').trigger("click"); await flushPromises()
    expect(connectButton(wrapper).attributes("disabled")).toBeUndefined()
    expect(api.offer).toHaveBeenCalledOnce()
    expect(api.start).toHaveBeenCalledOnce()
    await connectButton(wrapper).trigger("click")
    await flushPromises()
    expect(api.offer).toHaveBeenCalledTimes(2)
    expect(api.offer).toHaveBeenLastCalledWith(expect.objectContaining({ audio: true }))
  },
)

test("splitting System status beside Desktop keeps both panels visible and active simultaneously", async () => {
  const { wrapper } = await setup({ desktop: true })
  const api = dockApi(wrapper)
  const desktopPanel = api.getPanel("desktop")!
  const systemPanel = api.getPanel("system")!
  systemPanel.api.moveTo({ group: desktopPanel.api.group, position: "right" })
  await flushPromises()

  expect(wrapper.getComponent(DesktopStub).props("visible")).toBe(true)
  expect(wrapper.getComponent(SystemStub).props("active")).toBe(true)

  // Focusing Desktop in the left group keeps System status active in the right group.
  desktopPanel.api.setActive()
  await flushPromises()
  expect(wrapper.getComponent(DesktopStub).props("visible")).toBe(true)
  expect(wrapper.getComponent(SystemStub).props("active")).toBe(true)
})

test("leaving Desktop during negotiation closes the peer and ignores a late answer", async () => {
  const { api } = mockDesktop()
  const answer = deferred<{ sdp: string }>()
  api.offer.mockReturnValueOnce(answer.promise)
  const { wrapper } = await setup({ desktop: true, realDesktop: true })
  await vi.waitFor(() => expect(wrapper.find("[data-desktop-stage]").exists()).toBe(true))
  await flushPromises()
  await connectButton(wrapper).trigger("click")
  await flushPromises()
  const peer = TestPeer.instances[0]!
  const sessionId = api.offer.mock.calls[0]![0].sessionId
  await selectPanel(wrapper, "files")
  expect(peer.close).toHaveBeenCalledOnce()
  expect(api.close).toHaveBeenCalledExactlyOnceWith(sessionId)

  answer.resolve({ sdp: "late-answer" })
  await flushPromises()
  expect(api.close).toHaveBeenCalledTimes(2)
  expect(api.close).toHaveBeenLastCalledWith(sessionId)
  expect(peer.setRemoteDescription).not.toHaveBeenCalled()
  expect(api.start).not.toHaveBeenCalled()
  await selectPanel(wrapper, "desktop")
  expect(api.offer).toHaveBeenCalledOnce()
  expect(connectButton(wrapper).attributes("disabled")).toBeUndefined()
})

test("reconciles only machine-owned shells, rejects a Session shell in the query, and creates or hangs up shells", async () => {
  const sessionShell: TerminalSummary = { ...shell, id: "session-shell", worktreeId: "worktree" }
  const dial = vi.spyOn(platformClient.terminal, "dial").mockImplementation(async options => ({
    id: options.terminalId, title: "zsh", cwd: "/workspace", cols: 80, rows: 24, status: "running",
  }))
  const hangup = vi.spyOn(platformClient.terminal, "hangup").mockResolvedValue()
  const { wrapper, router } = await setup({ desktop: true, sessions: [shell, sessionShell], query: { tab: "terminal", terminal: sessionShell.id } })

  expect(tabIds(wrapper)).toEqual(["desktop", "files", "system", `terminal:${shell.id}`])
  expect(dockApi(wrapper).activePanel?.id).toBe(`terminal:${shell.id}`)
  expect(wrapper.findComponent(DesktopStub).exists()).toBe(false)

  await router.replace({ query: { tab: "terminal", terminal: shell.id } })
  await flushPromises()
  expect(dockApi(wrapper).activePanel?.id).toBe(`terminal:${shell.id}`)

  // Create a second machine shell from the + menu.
  await wrapper.get('[aria-label="Add window"]').trigger("click")
  await flushPromises()
  await new DOMWrapper(document.body).get('[data-window-type="terminal"]').trigger("click")
  await flushPromises()
  expect(dial).toHaveBeenCalledOnce()
  const createdId = dial.mock.calls[0]![0].terminalId
  expect(dockApi(wrapper).activePanel?.id).toBe(`terminal:${createdId}`)

  // Closing the first shell tab hangs it up.
  await wrapper.get(`[data-window-tab-id="terminal:${shell.id}"] button`).trigger("click")
  await flushPromises()
  expect(hangup).toHaveBeenCalledExactlyOnceWith(shell.id)
  expect(tabIds(wrapper)).not.toContain(`terminal:${shell.id}`)
})

test("removing a background machine shell closes its tab without switching away from Files", async () => {
  const next: TerminalSummary = { ...shell, id: "next" }
  const { wrapper, terminals } = await setup({ sessions: [shell, next], query: { tab: "terminal", terminal: shell.id } })
  await selectPanel(wrapper, "files")
  terminals.sessions = [next]
  await flushPromises()
  expect(dockApi(wrapper).activePanel?.id).toBe("files")
  expect(wrapper.getComponent(FilesStub).isVisible()).toBe(true)
  expect(tabIds(wrapper)).toEqual(["desktop", "files", "system", `terminal:${next.id}`])
  terminals.sessions = []
  await flushPromises()
  expect(dockApi(wrapper).activePanel?.id).toBe("files")
  expect(tabIds(wrapper)).toEqual(["desktop", "files", "system"])
})

test("persists tiled window splits per Team and Machine while honoring explicit deep-link queries", async () => {
  const first = await setup({ desktop: true, ports: true })
  const firstApi = dockApi(first.wrapper)
  firstApi.getPanel("system")!.api.moveTo({ group: firstApi.getPanel("desktop")!.api.group, position: "right" })
  await flushPromises()
  const savedLayout = window.localStorage.getItem(`deskfleet.machine-window-layout-v1:team-1:${first.fleet.targetId}`)
  expect(savedLayout).toBeTruthy()
  for (const stop of cleanup.splice(0)) await stop()

  window.localStorage.setItem("deskfleet.machine-window-layout-v1:team-1:local-daemon", savedLayout!)
  const second = await setup({ desktop: true, ports: true })
  const secondApi = dockApi(second.wrapper)
  expect(secondApi.groups).toHaveLength(2)
  expect(secondApi.getPanel("system")!.api.group).not.toBe(secondApi.getPanel("desktop")!.api.group)

  // Deep-linking to Port forwarding activates it even with a persisted layout.
  for (const stop of cleanup.splice(0)) await stop()
  window.localStorage.setItem("deskfleet.machine-window-layout-v1:team-1:local-daemon", savedLayout!)
  const third = await setup({ desktop: true, ports: true, query: { tab: "ports" } })
  expect(dockApi(third.wrapper).activePanel?.id).toBe("ports")
  expect(third.wrapper.getComponent(PortsStub).props("active")).toBe(true)
})

test("machine control never exposes Worktree changes when switching tools", async () => {
  const { wrapper } = await setup({ query: { tab: "terminal", terminal: shell.id } })
  expect(wrapper.vm.worktree).toBeNull()
  await selectPanel(wrapper, "files")
  expect(wrapper.vm.worktree).toBeNull()
  await selectPanel(wrapper, "desktop")
  expect(wrapper.vm.worktree).toBeNull()
})

test.each([
  { desktop: false, expected: `terminal:${shell.id}` },
  { desktop: true, expected: "desktop" },
])("an invalid tab selects the default tool without exposing Worktree changes (desktop=$desktop)", async ({ desktop, expected }) => {
  const { wrapper } = await setup({ desktop, query: { tab: "invalid" } })
  expect(dockApi(wrapper).activePanel?.id).toBe(expected)
  expect(wrapper.vm.worktree).toBeNull()
})

test("an unknown machine mounts no tools or window manager tabs", async () => {
  const { wrapper, create, files } = await setup({ machineId: "missing", query: { tab: "files" } })
  expect(wrapper.find(".deskfleet-windows").exists()).toBe(false)
  expect(tabIds(wrapper)).toHaveLength(0)
  expect(wrapper.findComponent(LiveTerminalStub).exists()).toBe(false)
  expect(wrapper.findComponent(DesktopStub).exists()).toBe(false)
  expect(wrapper.findComponent(FilesStub).exists()).toBe(false)
  expect(wrapper.findComponent(SystemStub).exists()).toBe(false)
  expect(create).not.toHaveBeenCalled()
  expect(files.list).not.toHaveBeenCalled()
})

test("a machine outside the current adapter cannot start tools or create shells against the current machine", async () => {
  const target = vi.spyOn(platformClient.desktop, "target")
  const capabilities = vi.spyOn(platformClient.desktop, "capabilities")
  const offer = vi.spyOn(platformClient.desktop, "offer")
  const { wrapper, create, files } = await setup({ machineId: "other", realDesktop: true })
  expect(wrapper.findComponent(LiveTerminalStub).exists()).toBe(false)
  await selectPanel(wrapper, "files")
  expect(wrapper.findComponent(FilesStub).exists()).toBe(false)
  await selectPanel(wrapper, "system")
  expect(wrapper.findComponent(SystemStub).exists()).toBe(false)
  await selectPanel(wrapper, "desktop")
  await vi.waitFor(() => expect(wrapper.find("[data-desktop-stage]").exists()).toBe(true))
  await wrapper.get('[aria-label="Add window"]').trigger("click")
  await flushPromises()
  expect(new DOMWrapper(document.body).get('[data-window-type="terminal"]').attributes("data-disabled")).toBeDefined()
  expect(target).not.toHaveBeenCalled()
  expect(capabilities).not.toHaveBeenCalled()
  expect(offer).not.toHaveBeenCalled()
  expect(create).not.toHaveBeenCalled()
  expect(files.list).not.toHaveBeenCalled()
})

test("changing the machine clears previously visited panels and restores the saved active window with a fresh instance", async () => {
  const { wrapper, router, fleet } = await setup()
  const terminal = wrapper.getComponent(LiveTerminalStub).vm
  await selectPanel(wrapper, "desktop")
  await selectPanel(wrapper, "files")
  await selectPanel(wrapper, "system")
  const system = wrapper.getComponent(SystemStub).vm
  await router.push({ name: "machine-control", params: { machineId: "other" } })
  await flushPromises()
  expect(wrapper.findComponent(LiveTerminalStub).exists()).toBe(false)
  expect(wrapper.findComponent(DesktopStub).exists()).toBe(false)
  expect(wrapper.findComponent(FilesStub).exists()).toBe(false)
  expect(wrapper.findComponent(SystemStub).exists()).toBe(false)
  await router.push({ name: "machine-control", params: { machineId: fleet.targetId } })
  await flushPromises()
  expect(wrapper.getComponent(SystemStub).vm).not.toBe(system)
  expect(wrapper.findComponent(LiveTerminalStub).exists()).toBe(false)
  expect(wrapper.findComponent(DesktopStub).exists()).toBe(false)
  expect(wrapper.findComponent(FilesStub).exists()).toBe(false)
  await selectPanel(wrapper, `terminal:${shell.id}`)
  expect(wrapper.getComponent(LiveTerminalStub).vm).not.toBe(terminal)
})

test("System status mounts on demand and follows window visibility and machine presence", async () => {
  const { wrapper, fleet } = await setup()
  expect(wrapper.findComponent(SystemStub).exists()).toBe(false)
  await selectPanel(wrapper, "system")
  const system = wrapper.getComponent(SystemStub)
  const instance = system.vm
  expect(system.props()).toMatchObject({
    machineId: fleet.targetId, machineName: fleet.localDesktopTarget.name, online: true, active: true,
  })
  expect(wrapper.vm.worktree).toBeNull()
  await selectPanel(wrapper, `terminal:${shell.id}`)
  expect(system.props("active")).toBe(false)
  expect(system.isVisible()).toBe(false)
  await selectPanel(wrapper, "system")
  expect(wrapper.getComponent(SystemStub).vm).toBe(instance)
  expect(system.props("active")).toBe(true)
  fleet.localDesktopTarget.online = false
  await flushPromises()
  expect(system.props("online")).toBe(false)
})

test("the system query opens System status directly without mounting other tools", async () => {
  const { wrapper } = await setup({ query: { tab: "system" } })
  expect(wrapper.getComponent(SystemStub).props("active")).toBe(true)
  expect(wrapper.findComponent(LiveTerminalStub).exists()).toBe(false)
  expect(wrapper.findComponent(DesktopStub).exists()).toBe(false)
  expect(wrapper.findComponent(FilesStub).exists()).toBe(false)
})

test("Port forwarding mounts on demand with its Team and Machine and survives window switches", async () => {
  const { wrapper, fleet, ports, accountMachines } = await setup({ ports: true })
  expect(tabIds(wrapper)).toEqual(["desktop", "files", "system", "ports", `terminal:${shell.id}`])
  expect(wrapper.findComponent(PortsStub).exists()).toBe(false)
  await selectPanel(wrapper, "ports")
  const panel = wrapper.getComponent(PortsStub)
  expect(panel.props()).toMatchObject({ api: ports, target: { teamId: "team-1", machineId: fleet.targetId }, online: true, active: true })
  await selectPanel(wrapper, `terminal:${shell.id}`)
  expect(panel.isVisible()).toBe(false)
  expect(panel.props("active")).toBe(false)
  await selectPanel(wrapper, "ports")
  expect(wrapper.getComponent(PortsStub).vm).toBe(panel.vm)
  fleet.localDesktopTarget.online = false
  await flushPromises()
  expect(panel.props("online")).toBe(false)
  accountMachines.value = [{ id: fleet.targetId, teamId: "team-2" }]
  await flushPromises()
  expect(wrapper.getComponent(PortsStub).vm).not.toBe(panel.vm)
  expect(wrapper.getComponent(PortsStub).props("target")).toEqual({ teamId: "team-2", machineId: fleet.targetId })
  expect(ports.stop).not.toHaveBeenCalled()
})

test.each([
  { platform: "win32" as const },
  { platform: "darwin" as const },
  { platform: "linux" as const },
  { platform: "web" as const, mobile: true },
  { platform: "web" as const, mobile: true, compact: true },
])("the ports query opens only Port forwarding when portsApiKey is provided: %j", async options => {
  const { wrapper } = await setup({ ports: true, ...options, query: { tab: "ports" } })
  expect(wrapper.getComponent(PortsStub).props("active")).toBe(true)
  for (const component of [LiveTerminalStub, DesktopStub, FilesStub, SystemStub]) expect(wrapper.findComponent(component).exists()).toBe(false)
})

test.each([
  { ports: false },
  { platform: "web" as const, ports: false },
  { ports: true, local: true },
])("Port forwarding is hidden without a remote ports capability: %j", async options => {
  const { wrapper } = await setup({ ...options, query: { tab: "ports" } })
  expect(tabIds(wrapper)).not.toContain("ports")
  expect(wrapper.findComponent(PortsStub).exists()).toBe(false)
  expect(wrapper.getComponent(LiveTerminalStub).isVisible()).toBe(true)
})

test.each([{ account: false }, { machineId: "other" }, { machineId: "missing" }])("Port forwarding never guesses a target: %j", async options => {
  const { wrapper, ports } = await setup({ ...options, ports: true, query: { tab: "ports" } })
  expect(wrapper.findComponent(PortsStub).exists()).toBe(false)
  expect(ports.start).not.toHaveBeenCalled()
  expect(ports.list).not.toHaveBeenCalled()
})

test("compact viewports use MobileWindowManager with top-left machine prefix, lazy overview cards, and shell creation", async () => {
  const dial = vi.spyOn(platformClient.terminal, "dial").mockImplementation(async options => ({
    id: options.terminalId, title: "zsh", cwd: "/workspace", cols: 80, rows: 24, status: "running",
  }))
  const { wrapper, fleet, pinia } = await setup({ compact: true, desktop: true })
  // Avoid nested <main> landmarks inside App.vue's <main> router outlet.
  expect(wrapper.findAll("main")).toHaveLength(1)
  expect(wrapper.find("[data-mobile-windows]").exists()).toBe(true)
  expect(wrapper.get("[data-machine-control-header]").text()).toContain(fleet.localDesktopTarget.name)
  expect(wrapper.getComponent(DesktopStub).props("visible")).toBe(true)
  expect(wrapper.findComponent(FilesStub).exists()).toBe(false)
  expect(wrapper.findComponent(SystemStub).exists()).toBe(false)

  // Opening the overview pauses Desktop without eagerly mounting lazy siblings.
  await wrapper.get("[data-open-overview]").trigger("click")
  await flushPromises()
  expect(wrapper.getComponent(DesktopStub).props("visible")).toBe(false)
  expect(wrapper.findComponent(FilesStub).exists()).toBe(false)
  expect(wrapper.find("[data-unopened-files]").exists()).toBe(true)
  expect(wrapper.find("[data-unopened-system]").exists()).toBe(true)
  expect(wrapper.find("[data-unopened-terminal]").exists()).toBe(true)

  // Permanent tool cards have no close buttons in the overview.
  for (const id of ["desktop", "files", "system"]) {
    expect(wrapper.get(`[data-mobile-view="${id}"]`).find('button[aria-label^="Close "]').exists()).toBe(false)
  }

  // Selecting System status mounts and activates it, and pauses it behind the sidebar sheet.
  await wrapper.get('[data-view-overview] [aria-label="System status"]').trigger("click")
  await flushPromises()
  expect(wrapper.getComponent(SystemStub).props("active")).toBe(true)
  useLayoutStore(pinia).sidebarOpen = true
  await flushPromises()
  expect(wrapper.getComponent(SystemStub).props("active")).toBe(false)
  useLayoutStore(pinia).closeCompactPanel()
  await flushPromises()
  expect(wrapper.getComponent(SystemStub).props("active")).toBe(true)

  // Creating a shell from the overview mounts and selects the new terminal card.
  await wrapper.get("[data-open-overview]").trigger("click")
  await flushPromises()
  const newShellBtn = wrapper.findAll("button").find(button => button.text().includes("New terminal"))!
  await newShellBtn.trigger("click")
  await flushPromises()
  expect(dial).toHaveBeenCalledOnce()
  const createdId = dial.mock.calls[0]![0].terminalId
  expect(wrapper.get(`[data-mobile-view="terminal:${createdId}"]`).attributes("aria-hidden")).toBe("false")
})

test("RemoteControlView allows opening Web Preview windows directly beside machine terminals when portsApiKey is available", async () => {
  const { wrapper, fleet } = await setup({ ports: true, platform: "linux" })
  await wrapper.get('[aria-label="Add window"]').trigger("click")
  await flushPromises()
  await new DOMWrapper(document.body).get('[data-window-type="web-preview"]').trigger("click")
  await flushPromises()

  const webPreview = wrapper.get('[data-tool="web-preview"]')
  expect(webPreview.attributes("data-machine-id")).toBe(fleet.targetId)
  expect(tabIds(wrapper).some(id => id.startsWith("web-preview:"))).toBe(true)
})

test("restores a saved layout with a hidden permanent Ports group by making its group visible", async () => {
  window.localStorage.setItem("deskfleet.machine-window-layout-v1:team-1:local-daemon", JSON.stringify({
    grid: {
      root: {
        type: "branch",
        data: [
          { type: "leaf", data: { views: ["desktop", "files", "system", `terminal:${shell.id}`], activeView: "desktop", id: "1" }, size: 600 },
          { type: "leaf", data: { views: ["ports"], activeView: "ports", id: "2" }, size: 400, visible: false },
        ],
        size: 768,
      },
      width: 1000,
      height: 768,
      orientation: "HORIZONTAL",
    },
    panels: {
      desktop: { id: "desktop", contentComponent: "desktop", tabComponent: "props.defaultTabComponent", title: "Desktop", renderer: "always", minimumHeight: 120, minimumWidth: 220 },
      files: { id: "files", contentComponent: "files", tabComponent: "props.defaultTabComponent", title: "Files", renderer: "always", minimumHeight: 120, minimumWidth: 220 },
      system: { id: "system", contentComponent: "system", tabComponent: "props.defaultTabComponent", title: "System", renderer: "always", minimumHeight: 120, minimumWidth: 220 },
      [`terminal:${shell.id}`]: { id: `terminal:${shell.id}`, contentComponent: "terminal", tabComponent: "props.defaultTabComponent", params: { terminalId: shell.id }, title: "Shell 1", renderer: "always", minimumHeight: 120, minimumWidth: 220 },
      ports: { id: "ports", contentComponent: "extension", tabComponent: "props.defaultTabComponent", title: "Ports", renderer: "always", minimumHeight: 120, minimumWidth: 220 },
    },
    activeGroup: "1",
  }))

  const { wrapper } = await setup({ ports: true, platform: "darwin" })
  const api = dockApi(wrapper)
  const portsPanel = api.getPanel("ports")
  expect(portsPanel).toBeDefined()
  expect(portsPanel!.api.group.api.isVisible).toBe(true)
  expect(tabIds(wrapper)).toContain("ports")
})
