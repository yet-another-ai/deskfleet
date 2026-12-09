import { getClient } from "@deskfleet/client/platform"
import type { DeskfleetDesktopApi } from "@deskfleet/client/desktop-api"
import type { PortForward, PortsApi } from "@deskfleet/client/ports"
import { DOMWrapper, flushPromises, mount, type VueWrapper } from "@vue/test-utils"
import { peek } from "injeca"
import { createPinia, disposePinia } from "pinia"
import { afterEach, beforeAll, beforeEach, expect, test, vi } from "vitest"
import { computed, defineComponent, h, ref } from "vue"
import { accountSessionKey } from "../../composables/account-session-context.ts"
import { platformClientKey } from "../../composables/usePlatformClient.ts"
import { i18n } from "../../i18n/index.ts"
import { router } from "../../router/index.ts"
import { windowsSdkKey, type WindowHostContext } from "../../sdk/index.ts"
import { useFleetStore } from "../../stores/fleet.ts"
import { catalogFixture, sessionId } from "../../test/catalog.ts"
import { createTestUiShell, type TestUiShellContext } from "../../test/ui-shell.ts"
import AgentMarkdown from "../../components/session/AgentMarkdown.vue"
import AgentResourceLink from "../../components/session/AgentResourceLink.vue"
import SessionConversationPane from "../../components/session/SessionConversationPane.vue"

const mounted: Array<{ wrapper: VueWrapper; pinia: ReturnType<typeof createPinia>; shell: TestUiShellContext }> = []
const page = () => new DOMWrapper(document.body)
const actionOrder = () => page().findAll("[data-loopback-link-actions] button").map(btn =>
  btn.attributes("data-loopback-open-preview") !== undefined
    ? "preview"
    : btn.attributes("data-loopback-open-external") !== undefined ? "external" : "cancel",
)

beforeAll(async () => { await import("./SessionLoopbackLinkDialog.vue") })
beforeEach(() => { i18n.global.locale.value = "en-US" })
afterEach(async () => {
  for (const { wrapper, pinia, shell } of mounted.splice(0)) {
    wrapper.unmount()
    disposePinia(pinia)
    await shell.dispose()
  }
  vi.restoreAllMocks()
  await router.replace("/")
})

async function setup(options: {
  platform?: DeskfleetDesktopApi["platform"]
  mobile?: boolean
  local?: boolean
  online?: boolean
  inSessionRoute?: boolean
  withSessionId?: boolean
} = {}) {
  const pinia = createPinia()
  const local = options.local ?? false
  const online = options.online ?? true
  const machineId = local ? "9007199254740999" : "remote-machine-1"
  await router.replace((options.inSessionRoute ?? true) ? `/sessions/${sessionId}` : "/")

  let seq = 0
  const activeForwards = new Map<string, PortForward>()
  const startMock = vi.fn(async (input: Parameters<PortsApi["start"]>[0]) => {
    const forward: PortForward = {
      id: `fwd-${++seq}`,
      target: input.target,
      targetHost: input.targetHost ?? "127.0.0.1",
      targetPort: input.targetPort,
      localHost: "127.0.0.1",
      localPort: 42000 + seq,
    }
    activeForwards.set(forward.id, forward)
    return forward
  })
  const openExternalMock = vi.fn(async (_url: string) => {})
  const platform = options.platform ?? "linux"
  const client: DeskfleetDesktopApi = {
    ...getClient(),
    platform,
    mobile: options.mobile,
    target: { id: machineId, local },
    openExternal: openExternalMock,
  }
  const ports: PortsApi | undefined = platform === "web" && !options.mobile
    ? undefined
    : { start: startMock, stop: vi.fn(async id => { activeForwards.delete(id) }), list: vi.fn(async () => [...activeForwards.values()]) }
  const shell = await createTestUiShell({
    api: client,
    ...(ports ? { ports } : {}),
  })
  if (options.inSessionRoute ?? true) {
    const hostCtx: WindowHostContext = {
      surface: "session",
      scopeId: sessionId,
      sessionId,
      platform,
      mobile: Boolean(options.mobile),
      machine: {
        id: machineId,
        name: local ? "local-box" : "remote-box",
        local,
        online,
        currentTarget: true,
        teamId: "team-1",
      },
    }
    shell.uiShell.state.activeWindowHosts.value = [{ id: Symbol("session-host"), context: computed(() => hostCtx) }]
  }

  const provide: Record<PropertyKey, unknown> = { [platformClientKey as symbol]: client, ...shell.provide }
  if (!local) {
    provide[accountSessionKey as symbol] = {
      localMachineId: computed(() => "different-local-machine"),
      machines: ref([{ id: machineId, teamId: "team-1", name: "remote-box", online, desktop: true, local: false }]),
    }
  }

  const Host = defineComponent({
    setup() {
      const fleet = useFleetStore(pinia)
      fleet.catalog = { ...catalogFixture(), machineId }
      fleet.localDesktopTarget = { id: machineId, name: local ? "local-box" : "remote-box", online, desktop: true }
      return () => h(
        SessionConversationPane,
        { readingId: "reading-1", ...((options.withSessionId ?? true) ? { sessionId } : {}), ready: true },
        {
          default: () => [
            h(AgentMarkdown, { text: "Preview [dev server](http://localhost:5173/docs?tab=1#top) or [external](https://example.com/docs) or [tls](https://localhost:8443)." }),
            h(AgentResourceLink, { uri: "http://127.0.0.1:8080/health", name: "Health check" }),
          ],
        },
      )
    },
  })

  const wrapper = mount(Host, {
    attachTo: document.body,
    global: { plugins: [pinia, router, i18n], provide, stubs: { WindowToolbar: true } },
  })
  mounted.push({ wrapper, pinia, shell })
  await flushPromises()
  const windowsSdkResult = peek(shell.uiShell.container, windowsSdkKey)
  const windowsSdk = windowsSdkResult.kind === "resolved" ? windowsSdkResult.value : undefined
  return { wrapper, windowsSdk, startMock, openExternalMock }
}

test("clicking Markdown loopback link opens confirmation dialog and defaults to opening in session preview", async () => {
  const { wrapper, windowsSdk, startMock, openExternalMock } = await setup({ local: false })
  const clickEvent = new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 })
  wrapper.get('a[href="http://localhost:5173/docs?tab=1#top"]').element.dispatchEvent(clickEvent)
  await flushPromises()

  expect(clickEvent.defaultPrevented).toBe(true)
  expect(page().get("[data-loopback-link-url]").text()).toBe("http://localhost:5173/docs?tab=1#top")
  expect(page().get("[data-loopback-link-dialog]").text()).toContain("remote-box")
  expect(document.activeElement).toBe(page().get("[data-loopback-open-preview]").element)
  expect(actionOrder()).toEqual(["cancel", "external", "preview"])

  await page().get("[data-loopback-open-preview]").trigger("click")
  await flushPromises()
  expect(windowsSdk?.lastOpenRequest.value).toMatchObject({
    windowId: "web-preview",
    target: { sessionId },
    params: { url: "http://localhost:5173/docs?tab=1#top" },
  })
  expect(startMock).not.toHaveBeenCalled()
  expect(openExternalMock).not.toHaveBeenCalled()
})

test("confirmation dialog opens remote loopback link in external browser via port forward and local link directly", async () => {
  const remote = await setup({ local: false })
  await remote.wrapper.get('a[href="http://127.0.0.1:8080/health"]').trigger("click")
  await flushPromises()
  await page().get("[data-loopback-open-external]").trigger("click")
  await flushPromises()

  expect(remote.startMock).toHaveBeenCalledExactlyOnceWith({
    target: { teamId: "team-1", machineId: "remote-machine-1" },
    targetHost: "127.0.0.1",
    targetPort: 8080,
  })
  expect(remote.openExternalMock).toHaveBeenCalledExactlyOnceWith("http://127.0.0.1:42001/health")
  remote.wrapper.unmount()

  const localView = await setup({ local: true })
  await localView.wrapper.get('a[href="http://localhost:5173/docs?tab=1#top"]').trigger("click")
  await flushPromises()
  await page().get("[data-loopback-open-external]").trigger("click")
  await flushPromises()
  expect(localView.startMock).not.toHaveBeenCalled()
  expect(localView.openExternalMock).toHaveBeenCalledExactlyOnceWith("http://localhost:5173/docs?tab=1#top")
})

test("context menu Open link on loopback URL opens confirmation dialog instead of direct openExternal", async () => {
  const { wrapper, openExternalMock } = await setup({ local: false })
  await wrapper.get('a[href="http://localhost:5173/docs?tab=1#top"]').trigger("contextmenu", { clientX: 20, clientY: 20 })
  await flushPromises()
  await page().get('[data-pane-action="open-link"]').trigger("click")
  await flushPromises()

  expect(openExternalMock).not.toHaveBeenCalled()
  expect(page().find("[data-loopback-link-dialog]").exists()).toBe(true)
})

test("compact mobile layout stacks three full-width action buttons with primary action first in DOM and focus order", async () => {
  vi.spyOn(window, "matchMedia").mockImplementation(query => Object.assign(new EventTarget(), { matches: query.includes("max-width"), media: query }) as MediaQueryList)
  const { wrapper } = await setup({ local: false, mobile: true })
  await wrapper.get('a[href="http://localhost:5173/docs?tab=1#top"]').trigger("click")
  await flushPromises()

  expect(page().get("[data-loopback-link-actions]").classes()).toContain("flex-col")
  for (const button of page().findAll("[data-loopback-link-actions] button")) {
    expect(button.classes()).toEqual(expect.arrayContaining(["w-full", "min-h-10"]))
  }
  expect(actionOrder()).toEqual(["preview", "external", "cancel"])
  expect(document.activeElement).toBe(page().get("[data-loopback-open-preview]").element)
})

test("leaves non-loopback links, https loopback, pure web browsers, and non-session views untouched", async () => {
  const { wrapper } = await setup({ local: false })
  for (const selector of ['a[href="https://example.com/docs"]', 'a[href="https://localhost:8443"]']) {
    const event = new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 })
    wrapper.get(selector).element.dispatchEvent(event)
    await flushPromises()
    expect(event.defaultPrevented).toBe(false)
    expect(page().find("[data-loopback-link-dialog]").exists()).toBe(false)
  }
  wrapper.unmount()

  for (const opts of [{ platform: "web" as const, mobile: false }, { inSessionRoute: false, withSessionId: false }]) {
    const view = await setup(opts)
    const event = new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 })
    view.wrapper.get('a[href="http://localhost:5173/docs?tab=1#top"]').element.dispatchEvent(event)
    await flushPromises()
    expect(event.defaultPrevented).toBe(false)
    expect(page().find("[data-loopback-link-dialog]").exists()).toBe(false)
    view.wrapper.unmount()
  }
})
