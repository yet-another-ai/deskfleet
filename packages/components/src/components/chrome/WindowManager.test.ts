import { getClient } from "@deskfleet/client/platform"
import type { DeskfleetDesktopApi } from "@deskfleet/client/desktop-api"
import type { PortsApi } from "@deskfleet/client/ports"
import { DOMWrapper, flushPromises, mount, type VueWrapper } from "@vue/test-utils"
import { peek } from "injeca"
import { createPinia, disposePinia } from "pinia"
import { DockviewVue, type DockviewReadyEvent } from "dockview-vue"
import { afterEach, expect, test, vi } from "vitest"
import { platformClientKey } from "../../composables/usePlatformClient.ts"
import { i18n } from "../../i18n/index.ts"
import { router } from "../../router/index.ts"
import { windowsSdkKey } from "../../sdk/index.ts"
import { useFleetStore } from "../../stores/fleet.ts"
import { useLayoutStore } from "../../stores/layout.ts"
import { openPreviewFromAction } from "../../stores/previews.ts"
import { useTerminalsStore } from "../../stores/terminals.ts"
import { catalogFixture, sessionId, sessionWorktreeId, workspaceId } from "../../test/catalog.ts"
import { deferred } from "../../test/desktop-media.ts"
import { createTestUiShell, type TestUiShellContext } from "../../test/ui-shell.ts"
import SessionWorkspaceView from "../../views/SessionWorkspaceView.vue"

const mounted: Array<{ wrapper: VueWrapper; pinia: ReturnType<typeof createPinia>; shell?: TestUiShellContext }> = []
const desktopStub = { props: ["sessionId", "active"], template: '<div data-session-desktops :data-session-id="sessionId" :data-active="String(active)" />' }
const webPreviewStub = {
  props: ["sessionId", "initialUrl"],
  emits: ["change"],
  template: '<div data-session-web-preview :data-session-id="sessionId" :data-url="initialUrl ?? \'\'"><button type="button" data-stub-commit @click="$emit(\'change\', \'http://localhost:5173/docs\')" /></div>',
}

afterEach(async () => {
  for (const { wrapper, pinia, shell } of mounted.splice(0)) {
    wrapper.unmount()
    disposePinia(pinia)
    await shell?.dispose()
  }
  Reflect.get(window, "happyDOM")?.setInnerWidth?.(1024)
  window.localStorage.clear()
  await router.replace("/")
})

interface SetupOptions {
  platform?: DeskfleetDesktopApi["platform"]
  mobile?: boolean
  ports?: PortsApi
}

async function setup(platformOrOptions: DeskfleetDesktopApi["platform"] | SetupOptions = "linux") {
  const options: SetupOptions = typeof platformOrOptions === "string"
    ? { platform: platformOrOptions }
    : platformOrOptions
  const platform = options.platform ?? "linux"
  const pinia = createPinia()
  useFleetStore(pinia).catalog = catalogFixture()
  useTerminalsStore(pinia).loaded = true
  await router.replace(`/sessions/${sessionId}`)
  const clientApi: DeskfleetDesktopApi = { ...getClient(), platform, mobile: options.mobile }
  const defaultDesktopPorts: PortsApi = { start: vi.fn(), stop: vi.fn(), list: vi.fn(async () => []) }
  const effectivePorts = "ports" in options
    ? options.ports
    : (platform !== "web" && !options.mobile ? defaultDesktopPorts : undefined)
  const shell = await createTestUiShell({
    api: clientApi,
    ...(effectivePorts ? { ports: effectivePorts } : {}),
  })
  const wrapper = mount(SessionWorkspaceView, {
    props: { sessionId }, attachTo: document.body,
    global: { plugins: [pinia, router, i18n], provide: { [platformClientKey as symbol]: clientApi, ...shell.provide }, stubs: {
      SessionView: true, ChangesPanel: true, SourceControlPanel: true, GithubPanel: true, SessionPreviewWindow: true, WindowToolbar: true,
      SessionDesktopPanel: desktopStub,
      SessionWebPreviewPanel: webPreviewStub,
    } },
  })
  mounted.push({ wrapper, pinia, shell })
  await flushPromises()
  const { api } = wrapper.getComponent(DockviewVue).emitted("ready")![0]![0] as DockviewReadyEvent
  const windowsResult = peek(shell.uiShell.container, windowsSdkKey)
  const windowsSdk = windowsResult.kind === "resolved" ? windowsResult.value : undefined
  return { wrapper, api, pinia, windowsSdk, shell }
}

test.each(["win32", "linux"] as const)("%s window controls reserve only the upper-right group as panes split and hide", async platform => {
  const { wrapper, api } = await setup(platform)
  const chat = api.getPanel("chat")!.api.group
  const changes = api.getPanel("changes")!.api.group
  // happy-dom has no layout; supply rendered rectangles while keeping real Dockview events.
  const chatRect = vi.spyOn(chat.element, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 900, 720))
  const changesRect = vi.spyOn(changes.element, "getBoundingClientRect").mockReturnValue(new DOMRect(900, 0, 300, 720))
  const insetGroups = () => wrapper.findAll("[data-window-header-actions].titlebar-overlay-inset").map(element => element.attributes("data-window-header-actions-group"))
  api.layout(1200, 720, true)
  await flushPromises()
  expect(insetGroups()).toEqual([changes.id])

  api.getPanel("desktops")!.api.moveTo({ group: changes, position: "bottom" })
  const desktops = api.getPanel("desktops")!.api.group
  changesRect.mockReturnValue(new DOMRect(900, 0, 300, 360))
  const desktopRect = vi.spyOn(desktops.element, "getBoundingClientRect").mockReturnValue(new DOMRect(900, 360, 300, 360))
  api.layout(1200, 720, true)
  await flushPromises()
  expect(insetGroups()).toEqual([changes.id])

  changes.api.setVisible(false)
  desktopRect.mockReturnValue(new DOMRect(900, 0, 300, 720))
  api.layout(1200, 720, true)
  await flushPromises()
  expect(insetGroups()).toEqual([desktops.id])

  desktops.api.setVisible(false)
  chatRect.mockReturnValue(new DOMRect(0, 0, 1200, 720))
  api.layout(1200, 720, true)
  await flushPromises()
  expect(insetGroups()).toEqual([chat.id])
})

test.each(["darwin", "web"] as const)("%s keeps the right side of session headers free of Windows/Linux control spacing", async platform => {
  const { wrapper, pinia } = await setup(platform)
  useLayoutStore(pinia).sidebarOpen = false
  await flushPromises()
  expect(wrapper.find(".titlebar-overlay-inset").exists()).toBe(false)
  expect(wrapper.get("[data-window-toolbar-group]").classes().includes("pl-20")).toBe(platform === "darwin")
})

test("Changes and Desktops follow their group's visible tab even when Chat has focus", async () => {
  const { wrapper, api } = await setup()
  const desktop = api.getPanel("desktops")!
  const changes = api.getPanel("changes")!
  const chat = api.getPanel("chat")!
  expect(desktop.api.group).toBe(changes.api.group)
  expect(desktop.api.group).not.toBe(chat.api.group)
  expect(changes.api.isVisible).toBe(true)
  expect(desktop.api.isVisible).toBe(false)
  const review = wrapper.getComponent({ name: "ChangesPanel" })
  expect(review.props("active")).toBe(true)
  expect(wrapper.find('[data-session-desktops][data-active="true"]').exists()).toBe(false)

  desktop.api.setActive()
  await flushPromises()
  expect(review.props("active")).toBe(false)
  expect(wrapper.get("[data-session-desktops]").attributes("data-session-id")).toBe(sessionId)
  expect(wrapper.get("[data-session-desktops]").attributes("data-active")).toBe("true")
  chat.api.setActive()
  await flushPromises()
  expect(wrapper.get("[data-session-desktops]").attributes("data-active")).toBe("true")
  changes.api.setActive()
  chat.api.setActive()
  await flushPromises()
  expect(review.props("active")).toBe(true)
  expect(wrapper.find('[data-session-desktops][data-active="true"]').exists()).toBe(false)
  desktop.api.setActive()
  desktop.api.group.api.setVisible(false)
  await flushPromises()
  expect(wrapper.find('[data-session-desktops][data-active="true"]').exists()).toBe(false)
})

test("a pending terminal and its late errors stay in the Session that requested it", async () => {
  const { api, wrapper, pinia } = await setup()
  const terminals = useTerminalsStore(pinia)
  const pending = deferred<Awaited<ReturnType<typeof terminals.create>>>()
  const create = vi.spyOn(terminals, "create").mockReturnValue(pending.promise)
  const chat = wrapper.get('[data-window-tab-id="chat"]').element.closest(".dv-groupview")!
  await new DOMWrapper(chat).get('[aria-label="Add window"]').trigger("click")
  await flushPromises()
  await new DOMWrapper(document.body).get('[data-window-type="terminal"]').trigger("click")
  await flushPromises()
  const options = create.mock.calls[0]![0]!
  expect(options.worktreeId).toBe(sessionWorktreeId)
  expect(api.activePanel?.id).toBe(`terminal:${options.terminalId}`)
  await wrapper.setProps({ sessionId: "next" })
  await flushPromises()
  expect(api.getPanel(`terminal:${options.terminalId}`)).toBeUndefined()
  pending.reject(new Error("Old shell unavailable"))
  await flushPromises()
  expect(wrapper.find("[data-error-notice]").exists()).toBe(false)
  expect(api.activePanel?.id).toBe("chat")
})

test("a shell that exits closes its window automatically", async () => {
  const { pinia } = await setup()
  const terminals = useTerminalsStore(pinia)
  const id = "exiting-shell"
  terminals.sessions.push({ id, title: "zsh", cwd: "/worktrees/api/session", cols: 80, rows: 24, status: "running", worktreeId: sessionWorktreeId })
  await flushPromises()
  const hangup = vi.spyOn(terminals, "hangup").mockImplementation(async terminalId => {
    terminals.sessions = terminals.sessions.filter(terminal => terminal.id !== terminalId)
  })
  terminals.sessions = terminals.sessions.map(terminal => terminal.id === id ? { ...terminal, status: "exited" as const, exitCode: 0 } : terminal)
  await flushPromises()
  expect(hangup).toHaveBeenCalledWith(id)
})

test("middle-click closes a background tab without activating it and leaves permanent tabs open", async () => {
  const { wrapper, api } = await setup()
  api.layout(1400, 800, true)
  const desktops = wrapper.get('[data-window-tab-id="desktops"]')
  const chat = api.getPanel("chat")!
  const chatWidth = chat.api.group.api.width
  await wrapper.get('[data-window-tab-id="chat"]').trigger("auxclick", { button: 1 })
  await desktops.trigger("auxclick", { button: 2 })
  await flushPromises()
  expect(api.getPanel("chat")).toBe(chat)
  expect(api.getPanel("desktops")!.api.group.api.isVisible).toBe(true)

  const press = new PointerEvent("pointerdown", { pointerType: "mouse", button: 1, bubbles: true, cancelable: true })
  desktops.element.dispatchEvent(press)
  expect(press.defaultPrevented).toBe(true)
  expect(api.getPanel("changes")!.api.isVisible).toBe(true)
  await desktops.get("span").trigger("auxclick", { button: 1 })
  await flushPromises()
  expect(api.getPanel("desktops")!.api.group.api.isVisible).toBe(false)
  expect(api.getPanel("changes")!.api.isVisible).toBe(true)
  expect(api.activePanel?.id).toBe("chat")
  expect(chat.api.group.api.width).toBe(chatWidth)
})

test.each(["desktops", "changes"])("reopening %s restores a usable width when the saved tab has no minimum", async id => {
  const { wrapper, api, pinia } = await setup()
  api.layout(1400, 800, true)
  const saved = api.toJSON()
  delete saved.panels[id]!.minimumWidth
  api.fromJSON(saved)
  await flushPromises()

  const panel = api.getPanel(id)!
  await wrapper.get(`[data-window-tab-id="${id}"]`).trigger("auxclick", { button: 1 })
  await flushPromises()
  expect(panel.api.group.api.isVisible).toBe(false)

  if (id === "changes") {
    useLayoutStore(pinia).requestDetailsOpen()
  } else {
    const chat = wrapper.get('[data-window-tab-id="chat"]').element.closest(".dv-groupview")!
    await new DOMWrapper(chat).get('[aria-label="Add window"]').trigger("click")
    await flushPromises()
    await new DOMWrapper(document.body).get('[data-window-type="desktops"]').trigger("click")
  }
  await flushPromises()
  expect(panel.api.isActive).toBe(true)
  expect(panel.api.group.api.isVisible).toBe(true)
  expect(panel.api.group.api.width).toBeGreaterThanOrEqual(220)
})

test("middle-clicking a preview in the overflow menu closes both the preview and the menu", async () => {
  const { wrapper, api, windowsSdk } = await setup()
  windowsSdk!.openWindow({ windowId: "web-preview", target: { sessionId }, params: { url: "http://localhost:5173" } })
  await flushPromises()
  api.getPanel("changes")!.api.setActive()
  const preview = wrapper.get('[data-window-tab-id^="web-preview:"]')
  // Give the tab a position outside the strip in happy-dom's zero-sized layout.
  const tab = preview.element.closest('[role="tab"]')!
  vi.spyOn(tab, "getBoundingClientRect").mockReturnValue(new DOMRect(100, 0, 80, 36))
  tab.closest('[role="tablist"]')!.dispatchEvent(new Event("scroll"))
  await wrapper.get(".dv-tabs-overflow-dropdown-root").trigger("click")
  await flushPromises()
  const page = new DOMWrapper(document.body)
  await page.get('.dv-tabs-overflow-container [data-window-tab-id^="web-preview:"]').trigger("auxclick", { button: 1 })
  await flushPromises()
  expect(page.find(".dv-tabs-overflow-container").exists()).toBe(false)
  expect(wrapper.find('[data-window-tab-id^="web-preview:"]').exists()).toBe(false)
  expect(api.activePanel?.id).toBe("changes")
})

test("closing a desktop tab pauses it and + reopens it in the requested group", async () => {
  const { wrapper, api } = await setup()
  api.getPanel("desktops")!.api.setActive()
  await flushPromises()
  await wrapper.get('[aria-label="Close Desktops"]').trigger("click")
  await flushPromises()
  expect(api.getPanel("desktops")!.api.group.api.isVisible).toBe(false)
  expect(api.getPanel("changes")!.api.group.api.isVisible).toBe(true)
  expect(wrapper.find('[data-session-desktops][data-active="true"]').exists()).toBe(false)

  const changesGroup = wrapper.get('[data-window-tab-id="changes"]').element.closest(".dv-groupview")!
  ;(changesGroup.querySelector('[aria-label="Add window"]') as HTMLButtonElement).click()
  await flushPromises()
  const reopen = new DOMWrapper(document.body).get('[data-window-type="desktops"]')
  expect(reopen.attributes("data-disabled")).toBeUndefined()
  await reopen.trigger("click")
  await flushPromises()
  expect(api.getPanel("desktops")!.api.group).toBe(api.getPanel("changes")!.api.group)
  expect(wrapper.get("[data-session-desktops]").attributes("data-active")).toBe("true")
})

test.each([true, false])("adding GitHub from Chat keeps Chat visible (neighbor visible: %s)", async neighborVisible => {
  const { wrapper, api, pinia } = await setup()
  const chat = api.getPanel("chat")!
  const neighbor = api.getPanel("changes")!.api.group
  neighbor.api.setVisible(neighborVisible)
  const menu = async () => {
    const group = wrapper.get('[data-window-tab-id="chat"]').element.closest(".dv-groupview")!
    ;(group.querySelector('[aria-label="Add window"]') as HTMLButtonElement).click()
    await flushPromises()
    return new DOMWrapper(document.body)
  }
  expect((await menu()).find('[data-window-type="github"]').exists()).toBe(false)
  useFleetStore(pinia).catalog!.workspaceGithubRepositories = [{ workspaceId, repositories: ["deskfleet/demo"] }]
  await flushPromises()
  await new DOMWrapper(document.body).get('[data-window-type="github"]').trigger("click")
  await flushPromises()
  const github = api.getPanel("github")!
  expect(github.api.isVisible).toBe(true)
  expect(chat.api.isVisible).toBe(true)
  expect(github.api.group).not.toBe(chat.api.group)
  if (neighborVisible) expect(github.api.group).toBe(neighbor)
  await wrapper.get('[aria-label="Close GitHub"]').trigger("click")
  await flushPromises()
  expect(api.getPanel("github")).toBeUndefined()
})

test("resource previews reuse the desktop group when Changes is closed and pause desktop capture", async () => {
  const { wrapper, api, shell } = await setup()
  api.getPanel("desktops")!.api.setActive()
  await flushPromises()
  await wrapper.get('[aria-label="Close Changes"]').trigger("click")
  await flushPromises()
  const desktopGroup = api.getPanel("desktops")!.api.group
  expect(desktopGroup.api.isVisible).toBe(true)
  expect(openPreviewFromAction({ kind: "image", title: "Screenshot", content: "https://example.test/screen.png", source: { sessionId } }, shell?.uiShell)).toBe(true)
  await flushPromises()
  const preview = api.panels.find(panel => panel.id.startsWith("preview:"))!
  expect(preview.api.group).toBe(desktopGroup)
  expect(wrapper.find('[data-session-desktops][data-active="true"]').exists()).toBe(false)
})

test("a closed desktop tab stays closed when the Session layout is restored", async () => {
  const first = await setup()
  await first.wrapper.get('[aria-label="Close Desktops"]').trigger("click")
  await flushPromises()
  first.wrapper.unmount()
  disposePinia(first.pinia)
  mounted.splice(mounted.findIndex(value => value.wrapper === first.wrapper), 1)
  const second = await setup()
  expect(second.api.getPanel("desktops")!.api.group.api.isVisible).toBe(false)
  expect(second.wrapper.find('[data-session-desktops][data-active="true"]').exists()).toBe(false)
})

test("restoring a Chat-only layout never starts newly introduced desktop previews", async () => {
  const first = await setup()
  first.api.removePanel(first.api.getPanel("desktops")!)
  first.api.removePanel(first.api.getPanel("source-control")!)
  first.api.removePanel(first.api.getPanel("changes")!)
  await flushPromises()
  window.localStorage.setItem(`deskfleet.window-layout-v4:${sessionId}`, JSON.stringify(first.api.toJSON()))
  first.wrapper.unmount()
  disposePinia(first.pinia)
  mounted.splice(mounted.findIndex(value => value.wrapper === first.wrapper), 1)
  const second = await setup()
  expect(second.api.getPanel("desktops")!.api.group.api.isVisible).toBe(false)
  expect(second.wrapper.find('[data-session-desktops][data-active="true"]').exists()).toBe(false)
})

test("offers web preview creation in + menu for desktop and mobile, and omits it on pure web", async () => {
  for (const [opts, expected] of [
    ["linux", true],
    [{ platform: "web", mobile: true, ports: { start: vi.fn(), stop: vi.fn(), list: vi.fn() } }, true],
    [{ platform: "web", mobile: false, ports: undefined }, false],
  ] as const) {
    const view = await setup(opts)
    const changesGroup = view.wrapper.get('[data-window-tab-id="changes"]').element.closest(".dv-groupview")!
    ;(changesGroup.querySelector('[aria-label="Add window"]') as HTMLButtonElement).click()
    await flushPromises()
    expect(new DOMWrapper(document.body).find('[data-window-type="web-preview"]').exists()).toBe(expected)
    view.wrapper.unmount()
    disposePinia(view.pinia)
    mounted.splice(mounted.findIndex(value => value.wrapper === view.wrapper), 1)
  }
})

test("opens multiple web previews, persists URLs lazily across reload, and closes individual tabs", async () => {
  const first = await setup("linux")
  const openFromMenu = async () => {
    const group = first.wrapper.get('[data-window-tab-id="changes"]').element.closest(".dv-groupview")!
    ;(group.querySelector('[aria-label="Add window"]') as HTMLButtonElement).click()
    await flushPromises()
    await new DOMWrapper(document.body).get('[data-window-type="web-preview"]').trigger("click")
    await flushPromises()
  }

  await openFromMenu()
  await openFromMenu()
  expect(first.api.panels.filter(panel => panel.id.startsWith("web-preview:"))).toHaveLength(2)

  await first.wrapper.get("[data-stub-commit]").trigger("click")
  await flushPromises()
  const committedPanel = first.api.panels.find(panel => panel.id.startsWith("web-preview:") && Boolean(panel.params?.url))!
  expect(committedPanel.api.title).toBe("localhost:5173")

  // Move focus back to Changes so restored web preview tabs stay inactive until clicked.
  first.api.getPanel("changes")!.api.setActive()
  await flushPromises()

  expect(window.localStorage.getItem(`deskfleet.window-layout-v4:${sessionId}`)).toContain("http://localhost:5173/docs")

  first.wrapper.unmount()
  disposePinia(first.pinia)
  mounted.splice(mounted.findIndex(value => value.wrapper === first.wrapper), 1)

  const second = await setup("linux")
  const restored = second.api.panels.filter(panel => panel.id.startsWith("web-preview:"))
  expect(restored).toHaveLength(2)
  expect(second.wrapper.findAll("[data-session-web-preview]")).toHaveLength(0)

  const persistedPanel = restored.find(panel => Boolean(panel.params?.url))!
  expect(persistedPanel.api.title).toBe("localhost:5173")
  persistedPanel.api.setActive()
  await flushPromises()
  expect(second.wrapper.get("[data-session-web-preview]").attributes("data-url")).toBe("http://localhost:5173/docs")

  // Switching away keeps an already-opened web preview mounted.
  second.api.getPanel("changes")!.api.setActive()
  await flushPromises()
  expect(second.wrapper.findAll("[data-session-web-preview]")).toHaveLength(1)

  await second.wrapper.get(`[data-window-tab-id="${restored[0]!.id}"] button`).trigger("click")
  await flushPromises()
  expect(second.api.panels.filter(panel => panel.id.startsWith("web-preview:"))).toHaveLength(1)
})

test("webPreview window requests reuse matching host:port or blank tabs and open new tabs for distinct origins", async () => {
  const { wrapper, api, windowsSdk } = await setup("linux")
  const webPanels = () => api.panels.filter(panel => panel.id.startsWith("web-preview:"))

  // Create a blank web preview tab from the + menu.
  const group = wrapper.get('[data-window-tab-id="changes"]').element.closest(".dv-groupview")!
  ;(group.querySelector('[aria-label="Add window"]') as HTMLButtonElement).click()
  await flushPromises()
  await new DOMWrapper(document.body).get('[data-window-type="web-preview"]').trigger("click")
  await flushPromises()
  expect(webPanels()).toHaveLength(1)
  const firstId = webPanels()[0]!.id

  // First request reuses the blank tab.
  expect(windowsSdk!.openWindow({ windowId: "web-preview", target: { sessionId }, params: { url: "http://localhost:5173/start" } })).toBe(true)
  await flushPromises()
  expect(webPanels()).toHaveLength(1)
  expect(webPanels()[0]!.id).toBe(firstId)
  expect(webPanels()[0]!.api.title).toBe("localhost:5173")
  expect(wrapper.get("[data-session-web-preview]").attributes("data-url")).toBe("http://localhost:5173/start")

  // Different port opens a second tab.
  expect(windowsSdk!.openWindow({ windowId: "web-preview", target: { sessionId }, params: { url: "http://localhost:3000/admin" } })).toBe(true)
  await flushPromises()
  expect(webPanels()).toHaveLength(2)

  // Add another blank tab, then request a new path on localhost:5173: matching host:port wins over blank.
  ;(group.querySelector('[aria-label="Add window"]') as HTMLButtonElement).click()
  await flushPromises()
  await new DOMWrapper(document.body).get('[data-window-type="web-preview"]').trigger("click")
  await flushPromises()
  expect(webPanels()).toHaveLength(3)

  expect(windowsSdk!.openWindow({ windowId: "web-preview", target: { sessionId }, params: { url: "http://localhost:5173/docs" } })).toBe(true)
  await flushPromises()
  expect(webPanels()).toHaveLength(3)
  expect(api.getPanel(firstId)!.params?.url).toBe("http://localhost:5173/docs")
  expect(api.activePanel?.id).toBe(firstId)

  const persisted = window.localStorage.getItem(`deskfleet.window-layout-v4:${sessionId}`)!
  expect(persisted).toContain("http://localhost:5173/docs")
  expect(persisted).not.toContain("navigationId")
})

test("Owner Agent surfaces share SessionWorkspaceView for chat title, side-by-side previews, and GitHub tab insertion", async () => {
  const pinia = createPinia()
  const catalog = catalogFixture()
  catalog.workspaceGithubRepositories = [{ workspaceId, repositories: ["org/site"] }]
  useFleetStore(pinia).catalog = catalog
  useTerminalsStore(pinia).loaded = true
  await router.replace(`/workspaces/${workspaceId}/agent`)
  const clientApi: DeskfleetDesktopApi = { ...getClient(), platform: "linux" }
  const shell = await createTestUiShell({ api: clientApi })
  const wrapper = mount(SessionWorkspaceView, {
    props: { workspaceAgent: true, workspaceId }, attachTo: document.body,
    global: {
      plugins: [pinia, router, i18n],
      provide: { [platformClientKey as symbol]: clientApi, ...shell.provide },
      stubs: {
        SessionView: true,
        WorkspaceEntryView: { props: ["workspaceId"], template: '<div data-workspace-entry :data-workspace-id="workspaceId ?? \'\'" />' },
        ChangesPanel: true,
        SessionPreviewWindow: true,
        WindowToolbar: true,
        GithubPanel: { props: ["workspaceId"], emits: ["insert"], template: '<button data-stub-github-insert :data-workspace-id="workspaceId" @click="$emit(\'insert\')">Insert</button>' },
      },
    },
  })
  mounted.push({ wrapper, pinia, shell })
  await flushPromises()
  const { api } = wrapper.getComponent(DockviewVue).emitted("ready")![0]![0] as DockviewReadyEvent

  expect(api.panels.map(panel => panel.id)).toEqual(["chat"])
  expect(api.getPanel("chat")!.api.title).toBe("storefront")
  expect(wrapper.get("[data-workspace-entry]").attributes("data-workspace-id")).toBe(workspaceId)

  expect(openPreviewFromAction({ kind: "markdown", text: "# Preview", title: "Notes" }, shell.uiShell)).toBe(true)
  await flushPromises()
  expect(api.panels.some(panel => panel.id.startsWith("preview:"))).toBe(true)

  const group = api.getPanel("chat")!.api.group.element
  ;(group.querySelector('[aria-label="Add window"]') as HTMLButtonElement).click()
  await flushPromises()
  expect(new DOMWrapper(document.body).find('[data-window-type="changes"]').exists()).toBe(false)
  await new DOMWrapper(document.body).get('[data-window-type="github"]').trigger("click")
  await flushPromises()
  expect(api.getPanel("github")).toBeTruthy()
  expect(wrapper.get("[data-stub-github-insert]").attributes("data-workspace-id")).toBe(workspaceId)
  await wrapper.get("[data-stub-github-insert]").trigger("click")
  await flushPromises()
  expect(api.activePanel?.id).toBe("chat")
})

test("keeps Changes collapsed by default below 1024px while still allowing manual open", async () => {
  Reflect.get(window, "happyDOM")?.setInnerWidth?.(1023)
  const { wrapper, api } = await setup()
  expect(api.getPanel("chat")?.api.group.api.isVisible).toBe(true)
  expect(api.getPanel("changes")?.api.group.api.isVisible ?? false).toBe(false)

  const chatGroup = wrapper.get('[data-window-tab-id="chat"]').element.closest(".dv-groupview")!
  ;(chatGroup.querySelector('[aria-label="Add window"]') as HTMLButtonElement).click()
  await flushPromises()
  const changesItem = new DOMWrapper(document.body).get('[data-window-type="changes"]')
  expect(changesItem.attributes("data-disabled")).toBeUndefined()
  await changesItem.trigger("click")
  await flushPromises()
  expect(api.getPanel("changes")?.api.group.api.isVisible).toBe(true)
  expect(api.getPanel("changes")?.api.isVisible).toBe(true)
})

test("auto-opens Changes beside Chat at 1024px", async () => {
  Reflect.get(window, "happyDOM")?.setInnerWidth?.(1024)
  const { api } = await setup()
  expect(api.getPanel("chat")?.api.group.api.isVisible).toBe(true)
  expect(api.getPanel("changes")?.api.group.api.isVisible).toBe(true)
  expect(api.getPanel("changes")?.api.isVisible).toBe(true)
})
