import { getClient } from "@deskfleet/client/platform"
import type { DeskfleetDesktopApi } from "@deskfleet/client/desktop-api"
import type { PortsApi } from "@deskfleet/client/ports"
import { flushPromises, mount, type VueWrapper } from "@vue/test-utils"
import { peek } from "injeca"
import { createPinia, disposePinia } from "pinia"
import { afterEach, beforeEach, expect, test, vi } from "vitest"
import { platformClientKey } from "../../composables/usePlatformClient.ts"
import { i18n } from "../../i18n/index.ts"
import { router } from "../../router/index.ts"
import { windowsSdkKey } from "../../sdk/index.ts"
import { useFleetStore } from "../../stores/fleet.ts"
import { useLayoutStore } from "../../stores/layout.ts"
import { openPreviewFromAction } from "../../stores/previews.ts"
import { useTerminalsStore } from "../../stores/terminals.ts"
import { catalogFixture, sessionId, workspaceId } from "../../test/catalog.ts"
import { createTestUiShell, type TestUiShellContext } from "../../test/ui-shell.ts"
import { finishFakeAnim, mockElementAnimate, type FakeAnim } from "../../test/waapi-animate.ts"
import MobileWindowManager from "./MobileWindowManager.vue"
import SessionWorkspaceView from "../../views/SessionWorkspaceView.vue"

let wrapper: VueWrapper | undefined
let activeShell: TestUiShellContext | undefined
let pinia: ReturnType<typeof createPinia>
beforeEach(() => {
  pinia = createPinia()
  vi.spyOn(window, "matchMedia").mockImplementation(query => Object.assign(new EventTarget(), { matches: query.includes("max-width") || query.includes("prefers-reduced-motion"), media: query }) as MediaQueryList)
})
afterEach(async () => {
  wrapper?.unmount(); wrapper = undefined
  await activeShell?.dispose(); activeShell = undefined
  disposePinia(pinia)
  window.localStorage.clear()
  vi.restoreAllMocks()
  await router.replace("/")
})

const webPreviewStub = {
  props: ["sessionId", "initialUrl"],
  emits: ["change"],
  template: '<div data-session-web-preview :data-session-id="sessionId" :data-url="initialUrl ?? \'\'"><button type="button" data-stub-commit @click="$emit(\'change\', \'http://localhost:5173/app\')" /></div>',
}

interface SetupOptions {
  platform?: DeskfleetDesktopApi["platform"]
  mobile?: boolean
  ports?: PortsApi
}

async function setup(options: SetupOptions = {}) {
  await activeShell?.dispose(); activeShell = undefined
  useFleetStore(pinia).catalog = catalogFixture()
  useTerminalsStore(pinia).loaded = true
  await router.replace(`/sessions/${sessionId}`)
  const baseClient = getClient()
  const platform = options.platform ?? "web"
  const mobile = options.mobile ?? true
  const ports = "ports" in options
    ? options.ports
    : {
        start: async () => ({
          id: "fwd-1",
          target: { teamId: "1", machineId: "1" },
          targetHost: "localhost" as const,
          targetPort: 5173,
          localHost: "127.0.0.1" as const,
          localPort: 41234,
        }),
        stop: async () => {},
        list: async () => [],
      }
  const clientApi: DeskfleetDesktopApi = { ...baseClient, platform, mobile }
  activeShell = await createTestUiShell({
    api: clientApi,
    ...(ports ? { ports } : {}),
  })
  wrapper = mount(SessionWorkspaceView, {
    props: { sessionId }, attachTo: document.body,
    global: {
      plugins: [pinia, router, i18n],
      provide: { [platformClientKey as symbol]: clientApi, ...activeShell.provide },
      stubs: {
        SessionView: true, ChangesPanel: true, SourceControlPanel: true, WindowToolbar: true,
        GithubPanel: { emits: ["insert"], template: '<button data-insert-github @click="$emit(\'insert\')">Insert</button>' },
        SessionDesktopPanel: { props: ["sessionId", "active"], template: '<div data-session-desktops :data-session-id="sessionId" :data-active="String(active)" />' },
        SessionWebPreviewPanel: webPreviewStub,
      },
    },
  })
  await flushPromises()
  return wrapper
}

test.each(["darwin", "win32", "linux", "web"] as const)("%s reserves native window controls in the compact header", async platform => {
  const view = await setup({ platform })
  const header = view.get("[data-mobile-windows] > header")
  expect(header.classes()).toContain(platform === "darwin" ? "pl-20" : "pl-3")
  expect(header.classes().includes("titlebar-overlay-inset")).toBe(platform === "win32" || platform === "linux")
})

test("mobile overview does not mount desktop previews until explicitly selected", async () => {
  const view = await setup()
  expect(view.find("[data-session-desktops]").exists()).toBe(false)
  await view.get("[data-open-overview]").trigger("click")
  await flushPromises()
  expect(view.find("[data-session-desktops]").exists()).toBe(false)
  expect(view.find("[data-unopened-desktops]").exists()).toBe(true)
  await view.get('[data-view-overview] [aria-label="Desktops"]').trigger("click")
  await flushPromises()
  expect(view.get("[data-session-desktops]").attributes("data-session-id")).toBe(sessionId)
  expect(view.get("[data-session-desktops]").attributes("data-active")).toBe("true")
})

test("mobile overview adds a GitHub tab and returns to chat after inserting a reference", async () => {
  const view = await setup()
  useFleetStore(pinia).catalog!.workspaceGithubRepositories = [{ workspaceId, repositories: ["org/site"] }]
  await view.get("[data-open-overview]").trigger("click")
  await flushPromises()
  const add = view.findAll("button").find(button => button.text() === "Add GitHub tab")!
  await add.trigger("click")
  await flushPromises()
  expect(view.get('[data-mobile-view="github"]').attributes("aria-hidden")).toBe("false")
  await view.get("[data-insert-github]").trigger("click")
  await flushPromises()
  expect(view.get('[data-mobile-view="chat"]').attributes("aria-hidden")).toBe("false")
})

test("mobile previews pause in overview, behind the sidebar and when another view is selected", async () => {
  const view = await setup()
  await view.get("[data-open-overview]").trigger("click")
  await view.get('[data-view-overview] [aria-label="Desktops"]').trigger("click")
  await flushPromises()
  const panel = () => view.get("[data-session-desktops]")
  expect(panel().attributes("data-active")).toBe("true")
  const layout = useLayoutStore(pinia)
  layout.sidebarOpen = true
  await flushPromises()
  expect(panel().attributes("data-active")).toBe("false")
  layout.closeCompactPanel()
  await flushPromises()
  expect(panel().attributes("data-active")).toBe("true")
  await view.get("[data-open-overview]").trigger("click")
  await flushPromises()
  expect(panel().attributes("data-active")).toBe("false")
  await view.get('[data-view-overview] [aria-label="Changes"]').trigger("click")
  await flushPromises()
  expect(panel().attributes("data-active")).toBe("false")
  expect(view.get('[data-mobile-view="changes"]').attributes("aria-hidden")).toBe("false")
})

test("pure web omits mobile web preview creation even when persisted views exist", async () => {
  window.localStorage.setItem(
    `deskfleet.mobile-web-previews:${sessionId}`,
    JSON.stringify([{ id: "saved-1", url: "http://localhost:5173" }]),
  )
  const view = await setup({ platform: "web", mobile: false, ports: undefined })
  await view.get("[data-open-overview]").trigger("click")
  await flushPromises()

  expect(view.find("[data-new-web-preview]").exists()).toBe(false)
  expect(view.find('[data-mobile-view="web-preview:saved-1"]').exists()).toBe(false)
})

test("mobile overview creates, persists lazily, activates, and closes web previews", async () => {
  const first = await setup({ platform: "web", mobile: true })
  await first.get("[data-open-overview]").trigger("click")
  await flushPromises()

  await first.get("[data-new-web-preview]").trigger("click")
  await flushPromises()
  expect(first.find("[data-session-web-preview]").exists()).toBe(true)

  await first.get("[data-stub-commit]").trigger("click")
  await flushPromises()

  const storedAfterCommit = JSON.parse(window.localStorage.getItem(`deskfleet.mobile-web-previews:${sessionId}`)!)
  expect(storedAfterCommit).toHaveLength(1)
  expect(storedAfterCommit[0].url).toBe("http://localhost:5173/app")
  const previewId = storedAfterCommit[0].id as string

  first.unmount()
  disposePinia(pinia)
  pinia = createPinia()

  const second = await setup({ platform: "web", mobile: true })
  expect(second.find("[data-session-web-preview]").exists()).toBe(false)

  await second.get("[data-open-overview]").trigger("click")
  await flushPromises()
  expect(second.find("[data-session-web-preview]").exists()).toBe(false)
  expect(second.find("[data-unopened-web-preview]").exists()).toBe(true)

  await second.get(`[data-mobile-view="web-preview:${previewId}"] button[aria-label="localhost:5173"]`).trigger("click")
  await flushPromises()
  expect(second.find("[data-session-web-preview]").exists()).toBe(true)
  expect(second.get("[data-session-web-preview]").attributes("data-url")).toBe("http://localhost:5173/app")

  await second.get("[data-open-overview]").trigger("click")
  await flushPromises()
  await second.get(`[data-mobile-view="web-preview:${previewId}"] button[aria-label^="Close "]`).trigger("click")
  await flushPromises()

  expect(second.find(`[data-mobile-view="web-preview:${previewId}"]`).exists()).toBe(false)
  expect(JSON.parse(window.localStorage.getItem(`deskfleet.mobile-web-previews:${sessionId}`)!)).toEqual([])
})

test("mobile webPreview window requests reuse blank or matching host:port entries and create new entries for distinct ports", async () => {
  const view = await setup({ platform: "web", mobile: true })
  const windowsResult = peek(activeShell!.uiShell.container, windowsSdkKey)
  if (windowsResult.kind !== "resolved") throw new Error("Expected windowsSdkKey to resolve")
  const windowsSdk = windowsResult.value

  await view.get("[data-open-overview]").trigger("click")
  await flushPromises()
  await view.get("[data-new-web-preview]").trigger("click")
  await flushPromises()

  // Reuses the blank entry.
  expect(windowsSdk.openWindow({ windowId: "web-preview", target: { sessionId }, params: { url: "http://localhost:5173/first" } })).toBe(true)
  await flushPromises()
  let stored = JSON.parse(window.localStorage.getItem(`deskfleet.mobile-web-previews:${sessionId}`)!)
  expect(stored).toHaveLength(1)
  expect(stored[0].url).toBe("http://localhost:5173/first")
  expect(view.get("[data-session-web-preview]").attributes("data-url")).toBe("http://localhost:5173/first")

  // Reuses the same host:port entry and updates its path.
  expect(windowsSdk.openWindow({ windowId: "web-preview", target: { sessionId }, params: { url: "http://localhost:5173/updated" } })).toBe(true)
  await flushPromises()
  stored = JSON.parse(window.localStorage.getItem(`deskfleet.mobile-web-previews:${sessionId}`)!)
  expect(stored).toHaveLength(1)
  expect(stored[0].url).toBe("http://localhost:5173/updated")

  // Creates a second entry for a different port.
  expect(windowsSdk.openWindow({ windowId: "web-preview", target: { sessionId }, params: { url: "http://localhost:8080/api" } })).toBe(true)
  await flushPromises()
  stored = JSON.parse(window.localStorage.getItem(`deskfleet.mobile-web-previews:${sessionId}`)!)
  expect(stored).toHaveLength(2)
  expect(stored[1].url).toBe("http://localhost:8080/api")
})

test("selecting a non-first view from animated overview aligns pager scrollLeft after overflow-x-auto is restored", async () => {
  vi.spyOn(window, "matchMedia").mockImplementation(query => Object.assign(new EventTarget(), { matches: query.includes("max-width"), media: query }) as MediaQueryList)
  const anims: FakeAnim[] = []
  const animSpy = mockElementAnimate(anims)
  const origClientWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientWidth")
  Object.defineProperty(HTMLElement.prototype, "clientWidth", { configurable: true, get() { return 390 } })
  try {
    const view = await setup()
    const pager = view.get("[data-mobile-pager]").element as HTMLElement
    // Emulate browser clamping scrollLeft to 0 whenever the pager is not yet in overflow-x-auto mode.
    let rawScrollLeft = 0
    Object.defineProperty(pager, "scrollLeft", {
      configurable: true,
      get: () => rawScrollLeft,
      set: (value: number) => { rawScrollLeft = pager.classList.contains("overflow-x-auto") ? value : 0 },
    })

    await view.get("[data-open-overview]").trigger("click")
    await flushPromises()
    expect(anims.length).toBeGreaterThan(0)
    anims.splice(0).forEach(finishFakeAnim)
    await flushPromises()

    await view.get('[data-view-overview] [aria-label="Changes"]').trigger("click")
    await flushPromises()
    expect(anims.length).toBeGreaterThan(0)
    anims.splice(0).forEach(finishFakeAnim)
    await flushPromises()

    expect(pager.classList.contains("overflow-x-auto")).toBe(true)
    expect(pager.scrollLeft).toBe(390)
  } finally {
    animSpy.mockRestore()
    if (origClientWidth) Object.defineProperty(HTMLElement.prototype, "clientWidth", origClientWidth)
  }
})

test("mobile overview flows full-width new-window actions beneath the card grid without fixed single-row stage clipping", async () => {
  const view = await setup({ platform: "web", mobile: true })
  useFleetStore(pinia).catalog!.workspaceGithubRepositories = [{ workspaceId, repositories: ["org/site"] }]
  await view.get("[data-open-overview]").trigger("click")
  await flushPromises()

  const actions = view.get("[data-overview-actions]")
  const stage = actions.element.parentElement?.parentElement as HTMLElement
  expect(actions.element.parentElement?.classList.contains("[container:overview-actions/inline-size]")).toBe(true)
  expect(actions.classes()).toEqual(expect.arrayContaining(["flex", "flex-col", "@[40rem]/overview-actions:flex-row"]))
  expect(stage.style.height).toBe("auto")
  expect(stage.style.minHeight).toBe("120px")
  expect(stage.style.paddingTop).toBe("120px")

  const buttons = actions.findAll("button")
  expect(buttons.map(button => button.text())).toEqual(["Add GitHub tab", "New terminal", "New web preview", "New Android emulator preview"])
  for (const button of buttons) {
    expect(button.classes()).toEqual(expect.arrayContaining(["w-full", "min-h-11", "@[40rem]/overview-actions:w-auto"]))
  }

  // Adding the GitHub tab removes that button; when no actions remain, the container unmounts.
  await buttons[0]!.trigger("click")
  await flushPromises()
  await view.get("[data-open-overview]").trigger("click")
  await flushPromises()
  expect(view.findAll("[data-overview-actions] button").map(button => button.text())).toEqual(["New terminal", "New web preview", "New Android emulator preview"])

  view.unmount()
  const emptyView = await setup({ platform: "web", mobile: false, ports: undefined })
  useFleetStore(pinia).catalog = {
    ...catalogFixture(),
    workspaces: [],
    sessions: [],
  }
  await flushPromises()
  await emptyView.get("[data-open-overview]").trigger("click")
  await flushPromises()
  expect(emptyView.find("[data-overview-actions]").exists()).toBe(false)
})

test("Owner Agent surfaces share SessionWorkspaceView mobile chrome for workspace title, previews, and GitHub tab", async () => {
  const catalog = catalogFixture()
  catalog.workspaceGithubRepositories = [{ workspaceId, repositories: ["org/site"] }]
  useFleetStore(pinia).catalog = catalog
  useTerminalsStore(pinia).loaded = true
  await router.replace(`/workspaces/${workspaceId}/agent`)
  const clientApi: DeskfleetDesktopApi = { ...getClient(), platform: "web", mobile: true }
  activeShell = await createTestUiShell({ api: clientApi })
  wrapper = mount(SessionWorkspaceView, {
    props: { workspaceAgent: true, workspaceId, compact: true }, attachTo: document.body,
    global: {
      plugins: [pinia, router, i18n],
      provide: { [platformClientKey as symbol]: clientApi, ...activeShell.provide },
      stubs: {
        SessionView: true,
        WorkspaceEntryView: { props: ["workspaceId"], template: '<div data-workspace-entry :data-workspace-id="workspaceId ?? \'\'" />' },
        ChangesPanel: true,
        SessionPreviewWindow: true,
        WindowToolbar: true,
        GithubPanel: { props: ["workspaceId"], emits: ["insert"], template: '<button data-insert-github :data-workspace-id="workspaceId" @click="$emit(\'insert\')">Insert</button>' },
      },
    },
  })
  await flushPromises()

  expect(wrapper.get("h1").text()).toBe("storefront")
  expect(wrapper.get("[data-workspace-entry]").attributes("data-workspace-id")).toBe(workspaceId)

  expect(openPreviewFromAction({ kind: "markdown", text: "# Hi", title: "Preview" }, activeShell.uiShell)).toBe(true)
  await flushPromises()
  expect(wrapper.find('[data-mobile-view^="preview:"]').exists()).toBe(true)

  await wrapper.get("[data-open-overview]").trigger("click")
  await flushPromises()
  const add = wrapper.findAll("button").find(button => button.text() === "Add GitHub tab")!
  await add.trigger("click")
  await flushPromises()
  expect(wrapper.get('[data-mobile-view="github"]').attributes("aria-hidden")).toBe("false")
  expect(wrapper.get("[data-insert-github]").attributes("data-workspace-id")).toBe(workspaceId)
  await wrapper.get("[data-insert-github]").trigger("click")
  await flushPromises()
  expect(wrapper.get('[data-mobile-view="chat"]').attributes("aria-hidden")).toBe("false")
})

test("Escape returns from a companion tab to the default chat view before leaving the session", async () => {
  const localPinia = createPinia()
  const view = mount(MobileWindowManager, {
    attachTo: document.body,
    props: {
      headerId: "mobile-header",
      windows: [
        { id: "chat", title: "Chat" },
        { id: "changes", title: "Changes" },
      ],
      actions: [],
      defaultActiveId: "chat",
      onCloseWindow: () => {},
    },
    slots: {
      "panel-chat": "<div data-panel-chat>Chat</div>",
      "panel-changes": "<div data-panel-changes>Changes</div>",
    },
    global: { plugins: [localPinia, router, i18n], provide: { [platformClientKey as symbol]: { platform: "android", mobile: true } } },
  })
  await flushPromises()
  expect(view.get("[data-mobile-windows]").attributes("data-mobile-default-view")).toBe("chat")
  expect(view.get("[data-mobile-windows]").attributes("data-mobile-active-view")).toBe("chat")
  ;(view.vm as { focus(id: string): boolean }).focus("changes")
  await flushPromises()
  expect(view.get("[data-mobile-windows]").attributes("data-mobile-active-view")).toBe("changes")
  await view.get("[data-mobile-windows]").trigger("keydown.esc")
  await flushPromises()
  expect(view.get("[data-mobile-windows]").attributes("data-mobile-active-view")).toBe("chat")
  view.unmount()
  disposePinia(localPinia)
})

test("pager page changes and overview open blur a focused field so the soft keyboard can close", async () => {
  const localPinia = createPinia()
  const view = mount(MobileWindowManager, {
    attachTo: document.body,
    props: {
      headerId: "mobile-header",
      windows: [{ id: "chat", title: "Chat" }, { id: "changes", title: "Changes" }],
      actions: [],
      defaultActiveId: "chat",
      onCloseWindow: () => {},
    },
    slots: {
      "panel-chat": '<input data-chat-input />',
      "panel-changes": '<input data-changes-input />',
    },
    global: { plugins: [localPinia, router, i18n] },
  })
  await flushPromises()
  const input = view.get("[data-chat-input]").element as HTMLInputElement
  input.focus()
  expect(document.activeElement).toBe(input)
  expect((view.vm as unknown as { focus: (id: string) => boolean }).focus("changes")).toBe(true)
  await flushPromises()
  expect(document.activeElement).not.toBe(input)

  const changesInput = view.get("[data-changes-input]").element as HTMLInputElement
  changesInput.focus()
  expect(document.activeElement).toBe(changesInput)
  await view.get("[data-open-overview]").trigger("click")
  await flushPromises()
  expect(document.activeElement).not.toBe(changesInput)

  view.unmount()
  disposePinia(localPinia)
})

test("compact chromeless window exposes Back + Home controls when route diverges", async () => {
  const initialPath = "/sessions/30?window=chromeless&machine=local-daemon"
  window.location.hash = `#${initialPath}`
  await router.replace(initialPath)
  const localPinia = createPinia()
  const view = mount(MobileWindowManager, {
    attachTo: document.body,
    props: {
      headerId: "mobile-header",
      windows: [{ id: "chat", title: "Chat" }],
      actions: [],
      defaultActiveId: "chat",
      showAddMenu: false,
      onCloseWindow: () => {},
    },
    slots: { "panel-chat": "<div data-panel-chat>Chat</div>" },
    global: { plugins: [localPinia, router, i18n] },
  })
  await flushPromises()
  expect(view.find('button[aria-label="Back"]').exists()).toBe(false)
  expect(view.find("[data-chromeless-home]").exists()).toBe(false)

  await router.push("/sessions/42")
  await flushPromises()
  expect(view.find('button[aria-label="Back"]').exists()).toBe(true)
  expect(view.find("[data-chromeless-home]").exists()).toBe(true)

  await view.get("[data-chromeless-home]").trigger("click")
  await flushPromises()
  expect(router.currentRoute.value.fullPath).toBe(initialPath)
  expect(view.find("[data-chromeless-home]").exists()).toBe(false)

  view.unmount()
  disposePinia(localPinia)
  window.location.hash = ""
})
