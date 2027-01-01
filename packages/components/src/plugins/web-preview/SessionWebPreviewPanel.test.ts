import { getClient } from "@deskfleet/client/platform"
import type { DeskfleetDesktopApi } from "@deskfleet/client/desktop-api"
import type { PortForward, PortsApi } from "@deskfleet/client/ports"
import { flushPromises, mount, type VueWrapper } from "@vue/test-utils"
import { createPinia, disposePinia } from "pinia"
import { afterEach, expect, test, vi } from "vitest"
import { computed, defineComponent, h, ref } from "vue"
import { platformClientKey } from "../../composables/usePlatformClient.ts"
import { accountSessionKey } from "../../composables/account-session-context.ts"
import { i18n } from "../../i18n/index.ts"
import { useAgentSessionsStore } from "../../stores/agent-sessions.ts"
import { useFleetStore } from "../../stores/fleet.ts"
import { catalogFixture, sessionId } from "../../test/catalog.ts"
import { createTestUiShell, type TestUiShellContext } from "../../test/ui-shell.ts"
import SessionWebPreviewPanel from "./SessionWebPreviewPanel.vue"

const mounted: Array<{ wrapper: VueWrapper; pinia: ReturnType<typeof createPinia>; shell: TestUiShellContext }> = []

afterEach(async () => {
  vi.restoreAllMocks()
  for (const { wrapper, pinia, shell } of mounted.splice(0)) {
    wrapper.unmount()
    disposePinia(pinia)
    await shell.dispose()
  }
})

interface SetupOptions {
  platform?: DeskfleetDesktopApi["platform"]
  mobile?: boolean
  local?: boolean
  online?: boolean
  initialUrl?: string | null
  withDevTools?: boolean
}

async function setup(options: SetupOptions = {}) {
  const pinia = createPinia()
  const local = options.local ?? true
  const online = options.online ?? true
  const machineId = local ? "9007199254740999" : "remote-machine-1"
  let forwardSeq = 0

  const activeForwards = new Map<string, PortForward>()
  const startMock = vi.fn(async (input: Parameters<PortsApi["start"]>[0]) => {
    const id = `fwd-${++forwardSeq}`
    const forward: PortForward = {
      id,
      target: input.target,
      targetHost: input.targetHost ?? "127.0.0.1",
      targetPort: input.targetPort,
      localHost: "127.0.0.1",
      localPort: 41233 + forwardSeq,
    }
    activeForwards.set(id, forward)
    return forward
  })
  const stopMock = vi.fn(async (id: string) => { activeForwards.delete(id) })
  const openExternalMock = vi.fn(async () => {})
  const devToolsToggleMock = vi.fn(async () => true)

  const ports: PortsApi = {
    start: startMock,
    stop: stopMock,
    list: async () => [...activeForwards.values()],
  }
  const client: DeskfleetDesktopApi = {
    ...getClient(),
    platform: options.platform ?? "linux",
    mobile: options.mobile,
    target: { id: machineId, local },
    ...(options.withDevTools ? {
      application: {
        restart: vi.fn(async () => {}),
        // Host application.devtools still exists for DeskFleet shell inspect menus,
        // but Web Preview must not expose a toolbar that opens that host webContents.
        devtools: {
          isOpen: vi.fn(async () => false),
          toggle: devToolsToggleMock,
          onChanged: () => () => {},
        },
      },
    } : {}),
    ...(options.mobile ? { openExternal: openExternalMock } : {}),
  }

  const shell = await createTestUiShell({ api: client, ports })
  const provide: Record<PropertyKey, unknown> = { [platformClientKey as symbol]: client, ...shell.provide }
  if (!local) {
    provide[accountSessionKey as symbol] = {
      localMachineId: computed(() => "different-local-machine"),
      machines: ref([{ id: machineId, teamId: "1", name: "remote-box", online, desktop: true, local: false }]),
    }
  }

  let fleet!: ReturnType<typeof useFleetStore>
  let agents!: ReturnType<typeof useAgentSessionsStore>
  const urlRef = ref<string | null>(options.initialUrl ?? null)
  const navigationIdRef = ref<number | undefined>(undefined)
  const Host = defineComponent({
    setup() {
      fleet = useFleetStore(pinia)
      agents = useAgentSessionsStore(pinia)
      fleet.catalog = { ...catalogFixture(), machineId }
      fleet.localDesktopTarget = { id: machineId, name: local ? "local-box" : "remote-box", online, desktop: true }
      return () => h(SessionWebPreviewPanel, {
        sessionId,
        ports,
        initialUrl: urlRef.value,
        navigationId: navigationIdRef.value,
      })
    },
  })

  const wrapper = mount(Host, { attachTo: document.body, global: { plugins: [pinia, i18n], provide } })
  mounted.push({ wrapper, pinia, shell })
  await flushPromises()
  return {
    wrapper,
    panel: () => wrapper.getComponent(SessionWebPreviewPanel),
    navigateFromHost: (url: string, navigationId?: number) => {
      urlRef.value = url
      if (navigationId !== undefined) navigationIdRef.value = navigationId
    },
    retireForward: (id: string) => activeForwards.delete(id),
    fleet,
    agents,
    startMock,
    stopMock,
    openExternalMock,
    devToolsToggleMock,
  }
}

test("desktop local connects directly in a sandboxed iframe, commits address edits, and opens externally", async () => {
  const windowOpen = vi.spyOn(window, "open").mockImplementation(() => null)
  const { wrapper, panel, startMock } = await setup({
    local: true,
    online: true,
    initialUrl: "http://localhost:5173",
  })

  expect(startMock).not.toHaveBeenCalled()
  const iframe = wrapper.get("[data-web-preview-iframe]")
  expect(iframe.attributes("src")).toBe("http://localhost:5173/")
  expect(iframe.attributes("sandbox")).toBe("allow-scripts allow-same-origin allow-forms allow-modals allow-downloads")
  expect(iframe.attributes("title")).toBe("localhost:5173")
  expect(wrapper.find("[data-web-preview-embed-hint]").exists()).toBe(true)
  expect(wrapper.find("[data-web-preview-go]").exists()).toBe(false)

  await wrapper.get("[data-web-preview-address]").setValue("https://localhost:5173/docs?view=1")
  await flushPromises()
  await wrapper.get("[data-web-preview-go]").trigger("click")
  await flushPromises()

  expect(wrapper.get("[data-web-preview-iframe]").attributes("src")).toBe("https://localhost:5173/docs?view=1")
  expect(panel().emitted("change")?.at(-1)).toEqual(["https://localhost:5173/docs?view=1"])

  await wrapper.get("[data-web-preview-external]").trigger("click")
  await flushPromises()
  expect(windowOpen).toHaveBeenCalledWith("https://localhost:5173/docs?view=1", "_blank", "noopener,noreferrer")
})

test("desktop local [::1] tunnels through 127.0.0.1 for CSP frame-src, surfaces error offline, and opens [::1] directly in browser", async () => {
  const windowOpen = vi.spyOn(window, "open").mockImplementation(() => null)
  const { wrapper, fleet, startMock, stopMock } = await setup({
    local: true,
    online: false,
    initialUrl: "https://[::1]:5173/v6",
  })

  // Offline local Desktop cannot run a Central-assisted port forward, so it shows an explicit error
  // instead of mounting a silently CSP-blocked <iframe src="https://[::1]:5173/v6">, while keeping
  // Open in browser active for direct OS-browser launch.
  expect(startMock).not.toHaveBeenCalled()
  expect(wrapper.find("[data-web-preview-iframe]").exists()).toBe(false)
  expect(wrapper.find("[data-web-preview-error]").exists()).toBe(true)

  await wrapper.get("[data-web-preview-external]").trigger("click")
  expect(windowOpen).toHaveBeenCalledWith("https://[::1]:5173/v6", "_blank", "noopener,noreferrer")

  // Once the local machine comes online, [::1] tunnels via 127.0.0.1:<localPort> so frame-src allows framing.
  fleet.localDesktopTarget = { ...fleet.localDesktopTarget, online: true }
  await flushPromises()
  expect(startMock).toHaveBeenCalledExactlyOnceWith({
    target: { teamId: "1", machineId: "9007199254740999" },
    targetHost: "::1",
    targetPort: 5173,
  })
  expect(wrapper.find("[data-web-preview-error]").exists()).toBe(false)
  expect(wrapper.get("[data-web-preview-iframe]").attributes("src")).toBe("https://127.0.0.1:41234/v6")
  expect((wrapper.get("[data-web-preview-address]").element as HTMLInputElement).value).toBe("https://[::1]:5173/v6")

  wrapper.unmount()
  await flushPromises()
  expect(stopMock).toHaveBeenCalledWith("fwd-1")
})

test("desktop remote tunnels via ports.start preserving localhost and https:, recovers retired forwards, and cleans up on change or unmount", async () => {
  const { wrapper, panel, startMock, stopMock, retireForward } = await setup({
    local: false,
    online: true,
    initialUrl: "https://localhost:5173",
  })

  expect(startMock).toHaveBeenCalledWith({
    target: { teamId: "1", machineId: "remote-machine-1" },
    targetHost: "localhost",
    targetPort: 5173,
  })

  expect(wrapper.get("[data-web-preview-iframe]").attributes("src")).toBe("https://localhost:41234/")
  expect((wrapper.get("[data-web-preview-address]").element as HTMLInputElement).value).toBe("https://localhost:5173")

  await wrapper.get("[data-web-preview-address]").setValue("https://localhost:5173/docs")
  await wrapper.get("form").trigger("submit")
  await flushPromises()
  expect(startMock).toHaveBeenCalledTimes(1)
  expect(wrapper.get("[data-web-preview-iframe]").attributes("src")).toBe("https://localhost:41234/docs")
  expect(panel().emitted("change")?.at(-1)).toEqual(["https://localhost:5173/docs"])

  expect(retireForward("fwd-1")).toBe(true)
  await wrapper.get("[data-web-preview-reload]").trigger("click")
  await flushPromises()
  expect(startMock).toHaveBeenCalledTimes(2)
  expect(wrapper.get("[data-web-preview-iframe]").attributes("src")).toBe("https://localhost:41235/docs")

  await wrapper.get("[data-web-preview-address]").setValue("http://127.0.0.1:3000/api")
  await wrapper.get("form").trigger("submit")
  await flushPromises()

  expect(stopMock).toHaveBeenCalledWith("fwd-1")
  expect(stopMock).toHaveBeenCalledWith("fwd-2")
  expect(startMock).toHaveBeenLastCalledWith({
    target: { teamId: "1", machineId: "remote-machine-1" },
    targetHost: "127.0.0.1",
    targetPort: 3000,
  })
  expect(wrapper.get("[data-web-preview-iframe]").attributes("src")).toBe("http://127.0.0.1:41236/api")

  wrapper.unmount()
  await flushPromises()
  expect(stopMock).toHaveBeenCalledWith("fwd-3")
})

test("Open in browser hands off the panel's single active forward without dialing a duplicate tunnel, surviving unmount and stopping on session archive", async () => {
  const { wrapper, agents, startMock, stopMock, openExternalMock } = await setup({
    platform: "web",
    mobile: true,
    local: false,
    online: true,
  })
  agents.sessions[sessionId] = {
    id: sessionId,
    title: "Active Session",
    provider: "claude",
    context: "directory",
    lifecycle: "ready",
    archiveState: "active",
    lastEventSeq: "1",
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
  }

  expect(wrapper.find("[data-web-preview-empty]").exists()).toBe(true)

  await wrapper.get("[data-web-preview-quick-port='5173']").trigger("click")
  await flushPromises()
  expect(startMock).toHaveBeenCalledTimes(1)
  expect(wrapper.get("[data-web-preview-iframe]").attributes("src")).toBe("http://localhost:41234/")

  // Clicking Open in browser hands off fwd-1 into the machine Pinia store instead of opening fwd-2.
  await wrapper.get("[data-web-preview-hint-external]").trigger("click")
  await flushPromises()
  expect(startMock).toHaveBeenCalledTimes(1)
  expect(openExternalMock).toHaveBeenCalledExactlyOnceWith("http://localhost:41234/")

  // Closing the Web Preview tab keeps fwd-1 alive for the external browser.
  wrapper.unmount()
  await flushPromises()
  expect(stopMock).not.toHaveBeenCalled()

  // Archiving the session stops the handed-off forward.
  agents.sessions[sessionId] = { ...agents.sessions[sessionId]!, archiveState: "archived" }
  await flushPromises()
  expect(stopMock).toHaveBeenCalledExactlyOnceWith("fwd-1")
})

test("keeps preview iframe mounted when openExternal rejects and re-establishes forward across archive and restore", async () => {
  const { wrapper, agents, startMock, stopMock, openExternalMock } = await setup({
    platform: "web",
    mobile: true,
    local: false,
    online: true,
    initialUrl: "http://localhost:5173",
  })
  agents.sessions[sessionId] = {
    id: sessionId,
    title: "Active Session",
    provider: "claude",
    context: "directory",
    lifecycle: "ready",
    archiveState: "active",
    lastEventSeq: "1",
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
  }

  expect(startMock).toHaveBeenCalledTimes(1)
  expect(wrapper.get("[data-web-preview-iframe]").attributes("src")).toBe("http://localhost:41234/")

  // Failing external browser launch keeps the live iframe mounted and rolls back handoff cleanly.
  openExternalMock.mockRejectedValueOnce(new Error("Browser launch blocked"))
  await wrapper.get("[data-web-preview-hint-external]").trigger("click")
  await flushPromises()
  expect(wrapper.find("[data-web-preview-iframe]").exists()).toBe(true)
  expect(wrapper.get("[data-web-preview-address-error]").text()).toContain("Browser launch blocked")
  expect(stopMock).not.toHaveBeenCalled()

  // Succeeding external launch hands off fwd-1; archiving stops fwd-1; restoring starts a fresh live fwd-2.
  await wrapper.get("[data-web-preview-hint-external]").trigger("click")
  await flushPromises()
  expect(startMock).toHaveBeenCalledTimes(1)

  agents.sessions[sessionId] = { ...agents.sessions[sessionId]!, archiveState: "archived" }
  await flushPromises()
  expect(stopMock).toHaveBeenCalledWith("fwd-1")
  expect(wrapper.find("[data-web-preview-archived]").exists()).toBe(true)
  expect(wrapper.find("[data-web-preview-iframe]").exists()).toBe(false)

  agents.sessions[sessionId] = { ...agents.sessions[sessionId]!, archiveState: "active" }
  await flushPromises()
  expect(startMock).toHaveBeenCalledTimes(2)
  expect(wrapper.find("[data-web-preview-archived]").exists()).toBe(false)
  expect(wrapper.get("[data-web-preview-iframe]").attributes("src")).toBe("http://localhost:41235/")
})

test("rejects invalid addresses and reconnects once offline remote machine returns online", async () => {
  const { wrapper, fleet, startMock } = await setup({ local: false, online: false })

  for (const invalid of ["ftp://localhost:5173", "http://example.com:3000", "99999"]) {
    await wrapper.get("[data-web-preview-address]").setValue(invalid)
    await wrapper.get("form").trigger("submit")
    await flushPromises()
    expect(wrapper.find("[data-web-preview-address-error]").exists()).toBe(true)
  }
  expect(startMock).not.toHaveBeenCalled()

  await wrapper.get("[data-web-preview-quick-port='5173']").trigger("click")
  await flushPromises()
  expect(wrapper.find("[data-web-preview-offline]").exists()).toBe(true)
  expect(startMock).not.toHaveBeenCalled()

  fleet.localDesktopTarget = { ...fleet.localDesktopTarget, online: true }
  await flushPromises()
  expect(wrapper.find("[data-web-preview-offline]").exists()).toBe(false)
  expect(startMock).toHaveBeenCalledTimes(1)
  expect(wrapper.find("[data-web-preview-iframe]").exists()).toBe(true)
})

test("shows loading progress bar, preserves iframe node across same-origin navigation, and supports viewport resizing", async () => {
  vi.useFakeTimers()
  try {
    const { wrapper } = await setup({ local: true, initialUrl: "http://localhost:5173" })
    const iframe = wrapper.get("[data-web-preview-iframe]")
    const initialEl = iframe.element
    expect(Number(wrapper.get("[data-web-preview-progress]").attributes("aria-valuenow"))).toBeGreaterThan(0)

    await iframe.trigger("load")
    expect(wrapper.get("[data-web-preview-progress]").attributes("aria-valuenow")).toBe("100")
    vi.advanceTimersByTime(300)
    await flushPromises()
    expect(wrapper.find("[data-web-preview-progress]").exists()).toBe(false)

    await wrapper.get("[data-web-preview-address]").setValue("http://localhost:5173/settings")
    await wrapper.get("form").trigger("submit")
    await flushPromises()
    expect(wrapper.get("[data-web-preview-iframe]").element).toBe(initialEl)
    expect(wrapper.get("[data-web-preview-iframe]").attributes("src")).toBe("http://localhost:5173/settings")
    expect(wrapper.find("[data-web-preview-progress]").exists()).toBe(true)

    await wrapper.get("[data-web-preview-viewport-trigger]").trigger("click")
    await flushPromises()
    document.querySelector<HTMLButtonElement>("[data-web-preview-viewport-preset='mobile']")!.click()
    await flushPromises()
    expect(wrapper.get("[data-web-preview-iframe]").element).toBe(initialEl)
    expect(wrapper.get("[data-web-preview-viewport-trigger]").text()).toContain("390×844")

    await wrapper.get("[data-web-preview-resize='corner']").trigger("keydown", { key: "ArrowRight" })
    await flushPromises()
    expect(wrapper.get("[data-web-preview-viewport-trigger]").text()).toContain("406×844")

    await wrapper.get("[data-web-preview-viewport-trigger]").trigger("click")
    await flushPromises()
    document.querySelector<HTMLButtonElement>("[data-web-preview-viewport-rotate]")!.click()
    await flushPromises()
    expect(wrapper.get("[data-web-preview-viewport-trigger]").text()).toContain("844×406")

    document.querySelector<HTMLButtonElement>("[data-web-preview-viewport-preset='responsive']")!.click()
    await flushPromises()
    expect(wrapper.find("[data-web-preview-frame]").exists()).toBe(false)
    expect(wrapper.get("[data-web-preview-iframe]").element).toBe(initialEl)
  } finally {
    vi.useRealTimers()
  }
})

test("does not expose a Web Preview DevTools control that would open host Electron DevTools", async () => {
  // Previews render in an in-page iframe, so application.devtoolsToggle targets the DeskFleet
  // host renderer webContents — never a guest preview. The toolbar must not offer that control.
  const desktop = await setup({ local: true, initialUrl: "http://localhost:5173", withDevTools: true })
  expect(desktop.wrapper.find("[data-web-preview-devtools]").exists()).toBe(false)
  expect(desktop.wrapper.find("[data-web-preview-iframe]").exists()).toBe(true)
  expect(desktop.devToolsToggleMock).not.toHaveBeenCalled()

  const mobile = await setup({ platform: "web", mobile: true, local: false, initialUrl: "http://localhost:5173" })
  expect(mobile.wrapper.find("[data-web-preview-devtools]").exists()).toBe(false)
})

test("reused panel navigates same-origin paths without restarting tunnel, updates scheme on http->https, and reloads on explicit repeat navigation", async () => {
  const remote = await setup({ local: false, initialUrl: "http://localhost:5173/old" })
  expect(remote.startMock).toHaveBeenCalledTimes(1)
  const firstIframe = remote.wrapper.get("[data-web-preview-iframe]").element
  expect(firstIframe.getAttribute("src")).toBe("http://localhost:41234/old")

  remote.navigateFromHost("http://localhost:5173/docs?tab=api", 1)
  await flushPromises()
  expect(remote.startMock).toHaveBeenCalledTimes(1)
  expect(remote.stopMock).not.toHaveBeenCalled()
  const updatedIframe = remote.wrapper.get("[data-web-preview-iframe]").element
  expect(updatedIframe).toBe(firstIframe)
  expect(updatedIframe.getAttribute("src")).toBe("http://localhost:41234/docs?tab=api")
  expect((remote.wrapper.get("[data-web-preview-address]").element as HTMLInputElement).value).toBe("http://localhost:5173/docs?tab=api")

  // Switching scheme (http -> https) on the same host:port is not ignored as same-origin.
  remote.navigateFromHost("https://localhost:5173/docs?tab=api", 2)
  await flushPromises()
  expect(remote.wrapper.get("[data-web-preview-iframe]").attributes("src")).toBe("https://localhost:41234/docs?tab=api")
  expect((remote.wrapper.get("[data-web-preview-address]").element as HTMLInputElement).value).toBe("https://localhost:5173/docs?tab=api")

  // Clicking the exact same link again increments navigationId and reloads the iframe in place.
  const preReloadIframe = remote.wrapper.get("[data-web-preview-iframe]").element
  remote.navigateFromHost("https://localhost:5173/docs?tab=api", 3)
  await flushPromises()
  expect(remote.startMock).toHaveBeenCalledTimes(1)
  expect(remote.wrapper.get("[data-web-preview-iframe]").element).not.toBe(preReloadIframe)
})

test("masks the iframe during splitter drags so sash pointer events are not swallowed", async () => {
  const { wrapper } = await setup({ local: true, initialUrl: "http://localhost:5173" })
  const iframe = wrapper.get("[data-web-preview-iframe]")
  expect(iframe.classes()).not.toContain("pointer-events-none")
  const sash = document.createElement("div")
  sash.className = "dv-sash"
  document.body.appendChild(sash)
  sash.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }))
  await flushPromises()
  expect(wrapper.get("[data-web-preview-iframe]").classes()).toContain("pointer-events-none")
  document.dispatchEvent(new PointerEvent("pointerup", { bubbles: true }))
  await flushPromises()
  expect(wrapper.get("[data-web-preview-iframe]").classes()).not.toContain("pointer-events-none")
  sash.remove()
})
