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
  let devToolsState = false
  const devToolsListeners = new Set<(open: boolean) => void>()
  const devToolsToggleMock = vi.fn(async () => {
    devToolsState = !devToolsState
    return devToolsState
  })
  const emitDevToolsChanged = (open: boolean) => {
    devToolsState = open
    for (const listener of devToolsListeners) listener(open)
  }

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
        devtools: {
          isOpen: vi.fn(async () => devToolsState),
          toggle: devToolsToggleMock,
          onChanged: (listener: (open: boolean) => void) => {
            devToolsListeners.add(listener)
            return () => { devToolsListeners.delete(listener) }
          },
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
  const urlRef = ref<string | null>(options.initialUrl ?? null)
  const navigationIdRef = ref<number | undefined>(undefined)
  const Host = defineComponent({
    setup() {
      fleet = useFleetStore(pinia)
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
    startMock,
    stopMock,
    openExternalMock,
    devToolsToggleMock,
    emitDevToolsChanged,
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
  expect(wrapper.find("[data-web-preview-go]").exists()).toBe(false)

  await wrapper.get("[data-web-preview-address]").setValue("http://localhost:5173/docs?view=1")
  await flushPromises()
  await wrapper.get("[data-web-preview-go]").trigger("click")
  await flushPromises()

  expect(wrapper.get("[data-web-preview-iframe]").attributes("src")).toBe("http://localhost:5173/docs?view=1")
  expect(panel().emitted("change")?.at(-1)).toEqual(["http://localhost:5173/docs?view=1"])

  await wrapper.get("[data-web-preview-external]").trigger("click")
  expect(windowOpen).toHaveBeenCalledWith("http://localhost:5173/docs?view=1", "_blank", "noopener,noreferrer")
})

test("desktop remote tunnels via ports.start, recovers retired forwards, and cleans up on change or unmount", async () => {
  const { wrapper, panel, startMock, stopMock, retireForward } = await setup({
    local: false,
    online: true,
    initialUrl: "http://localhost:5173",
  })

  expect(startMock).toHaveBeenCalledWith({
    target: { teamId: "1", machineId: "remote-machine-1" },
    targetHost: "localhost",
    targetPort: 5173,
  })

  expect(wrapper.get("[data-web-preview-iframe]").attributes("src")).toBe("http://127.0.0.1:41234/")
  expect((wrapper.get("[data-web-preview-address]").element as HTMLInputElement).value).toBe("http://localhost:5173")

  await wrapper.get("[data-web-preview-address]").setValue("http://localhost:5173/docs")
  await wrapper.get("form").trigger("submit")
  await flushPromises()
  expect(startMock).toHaveBeenCalledTimes(1)
  expect(wrapper.get("[data-web-preview-iframe]").attributes("src")).toBe("http://127.0.0.1:41234/docs")
  expect(panel().emitted("change")?.at(-1)).toEqual(["http://localhost:5173/docs"])

  expect(retireForward("fwd-1")).toBe(true)
  await wrapper.get("[data-web-preview-reload]").trigger("click")
  await flushPromises()
  expect(startMock).toHaveBeenCalledTimes(2)
  expect(wrapper.get("[data-web-preview-iframe]").attributes("src")).toBe("http://127.0.0.1:41235/docs")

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

test("mobile mode tunnels via ports.start and delegates external open to client.openExternal", async () => {
  const { wrapper, startMock, openExternalMock } = await setup({
    platform: "web",
    mobile: true,
    local: false,
    online: true,
  })

  expect(wrapper.find("[data-web-preview-empty]").exists()).toBe(true)

  await wrapper.get("[data-web-preview-quick-port='5173']").trigger("click")
  await flushPromises()
  expect(startMock).toHaveBeenCalledTimes(1)
  expect(wrapper.get("[data-web-preview-iframe]").attributes("src")).toBe("http://127.0.0.1:41234/")

  await wrapper.get("[data-web-preview-external]").trigger("click")
  expect(openExternalMock).toHaveBeenCalledWith("http://127.0.0.1:41234/")
})

test("rejects invalid addresses and reconnects once offline remote machine returns online", async () => {
  const { wrapper, fleet, startMock } = await setup({ local: false, online: false })

  for (const invalid of ["https://localhost:5173", "http://example.com:3000", "99999"]) {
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

test("toggles Electron DevTools on desktop and hides button when unavailable", async () => {
  const desktop = await setup({ local: true, initialUrl: "http://localhost:5173", withDevTools: true })
  vi.spyOn(desktop.wrapper.get("[data-web-preview-iframe]").element, "getBoundingClientRect").mockReturnValue({
    x: 100, y: 80, left: 100, top: 80, width: 400, height: 300, right: 500, bottom: 380, toJSON: () => ({}),
  })
  const btn = desktop.wrapper.get("[data-web-preview-devtools]")
  expect(btn.attributes("aria-pressed")).toBe("false")

  await btn.trigger("click")
  await flushPromises()
  expect(desktop.devToolsToggleMock).toHaveBeenCalledWith({ x: 300, y: 230 })
  expect(btn.attributes("aria-pressed")).toBe("true")
  desktop.emitDevToolsChanged(false)
  await flushPromises()
  expect(btn.attributes("aria-pressed")).toBe("false")

  const mobile = await setup({ platform: "web", mobile: true, local: false, initialUrl: "http://localhost:5173" })
  expect(mobile.wrapper.find("[data-web-preview-devtools]").exists()).toBe(false)
})

test("logs an error instead of silently swallowing DevTools toggle failures", async () => {
  const error = new Error("devtools failed")
  const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {})
  const desktop = await setup({ local: true, initialUrl: "http://localhost:5173", withDevTools: true })
  desktop.devToolsToggleMock.mockRejectedValueOnce(error)

  await desktop.wrapper.get("[data-web-preview-devtools]").trigger("click")
  await flushPromises()

  expect(errorSpy).toHaveBeenCalledWith("Could not toggle web preview DevTools", error)
})

test("reused panel navigates same-origin paths without restarting tunnel and reloads on explicit repeat navigation", async () => {
  const remote = await setup({ local: false, initialUrl: "http://localhost:5173/old" })
  expect(remote.startMock).toHaveBeenCalledTimes(1)
  const firstIframe = remote.wrapper.get("[data-web-preview-iframe]").element
  expect(firstIframe.getAttribute("src")).toBe("http://127.0.0.1:41234/old")

  remote.navigateFromHost("http://localhost:5173/docs?tab=api", 1)
  await flushPromises()
  expect(remote.startMock).toHaveBeenCalledTimes(1)
  expect(remote.stopMock).not.toHaveBeenCalled()
  const updatedIframe = remote.wrapper.get("[data-web-preview-iframe]").element
  expect(updatedIframe).toBe(firstIframe)
  expect(updatedIframe.getAttribute("src")).toBe("http://127.0.0.1:41234/docs?tab=api")
  expect((remote.wrapper.get("[data-web-preview-address]").element as HTMLInputElement).value).toBe("http://localhost:5173/docs?tab=api")

  // Clicking the exact same link again increments navigationId and reloads the iframe in place.
  remote.navigateFromHost("http://localhost:5173/docs?tab=api", 2)
  await flushPromises()
  expect(remote.startMock).toHaveBeenCalledTimes(1)
  expect(remote.wrapper.get("[data-web-preview-iframe]").element).not.toBe(firstIframe)
})
