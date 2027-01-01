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
import { windowsSdkKey, type WindowHostContext, type WindowSurfaceKind } from "../../sdk/index.ts"
import { useAgentSessionsStore } from "../../stores/agent-sessions.ts"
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
    : btn.attributes("data-loopback-open-external") !== undefined
      ? "external"
      : btn.attributes("data-loopback-copy") !== undefined
        ? "copy"
        : btn.attributes("data-loopback-open-local") !== undefined
          ? "local"
          : "cancel",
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
  surface?: WindowSurfaceKind
  inSessionRoute?: boolean
  withSessionId?: boolean
} = {}) {
  const pinia = createPinia()
  const local = options.local ?? false
  const online = options.online ?? true
  const surface = options.surface ?? "session"
  const withSessionId = options.withSessionId ?? surface !== "workspace-agent"
  const machineId = local ? "9007199254740999" : "remote-machine-1"
  await router.replace(
    (options.inSessionRoute ?? true)
      ? (surface === "workspace-agent" ? "/workspaces/1/agent" : `/sessions/${sessionId}`)
      : "/",
  )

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
  const stopMock = vi.fn(async (id: string) => { activeForwards.delete(id) })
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
    : { start: startMock, stop: stopMock, list: vi.fn(async () => [...activeForwards.values()]) }
  const shell = await createTestUiShell({
    api: client,
    ...(ports ? { ports } : {}),
  })
  if (options.inSessionRoute ?? true) {
    const hostCtx: WindowHostContext = {
      surface,
      scopeId: withSessionId ? sessionId : "workspace-1",
      ...(withSessionId ? { sessionId } : {}),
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

  let agents!: ReturnType<typeof useAgentSessionsStore>
  const readingIdRef = ref("reading-1")
  const paneKeyRef = ref("pane-1")
  const Host = defineComponent({
    setup() {
      const fleet = useFleetStore(pinia)
      agents = useAgentSessionsStore(pinia)
      fleet.catalog = { ...catalogFixture(), machineId }
      fleet.localDesktopTarget = { id: machineId, name: local ? "local-box" : "remote-box", online, desktop: true }
      return () => h(
        SessionConversationPane,
        { key: paneKeyRef.value, readingId: readingIdRef.value, ...(withSessionId ? { sessionId } : {}), ready: true },
        {
          default: () => [
            h(AgentMarkdown, { text: "Preview [dev server](http://localhost:5173/docs?tab=1#top) or [external](https://example.com/docs) or [tls](https://localhost:8443/secure)." }),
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
  return { wrapper, pinia, agents, windowsSdk, readingIdRef, paneKeyRef, retireForward: (id: string) => activeForwards.delete(id), startMock, stopMock, openExternalMock }
}

test("clicking HTTP or HTTPS Markdown loopback link opens confirmation dialog and defaults to opening in session preview", async () => {
  const { wrapper, windowsSdk, startMock, openExternalMock } = await setup({ local: false })
  const clickEvent = new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 })
  wrapper.get('a[href="https://localhost:8443/secure"]').element.dispatchEvent(clickEvent)
  await flushPromises()

  expect(clickEvent.defaultPrevented).toBe(true)
  expect(page().get("[data-loopback-link-url]").text()).toBe("https://localhost:8443/secure")
  expect(page().get("[data-loopback-link-dialog]").text()).toContain("remote-box")
  expect(document.activeElement).toBe(page().get("[data-loopback-open-preview]").element)
  expect(actionOrder()).toEqual(["cancel", "external", "preview"])

  await page().get("[data-loopback-open-preview]").trigger("click")
  await flushPromises()
  expect(windowsSdk?.lastOpenRequest.value).toMatchObject({
    windowId: "web-preview",
    target: { sessionId },
    params: { url: "https://localhost:8443/secure" },
  })
  expect(startMock).not.toHaveBeenCalled()
  expect(openExternalMock).not.toHaveBeenCalled()
})

test("tracks external forwards per machine Pinia and cleans up on session archive, already-archived session delete, or Pinia dispose", async () => {
  const remote = await setup({ local: false })
  remote.agents.sessions[sessionId] = {
    id: sessionId,
    title: "Remote Session",
    provider: "claude",
    context: "directory",
    lifecycle: "ready",
    archiveState: "active",
    lastEventSeq: "1",
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
  }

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

  // Unmounting the conversation pane (e.g. switching chats) keeps the external browser forward alive.
  remote.wrapper.unmount()
  await flushPromises()
  expect(remote.stopMock).not.toHaveBeenCalled()

  // Transitioning an active session to archiving/archived immediately stops its external forward.
  remote.agents.sessions[sessionId]!.archiveState = "archiving"
  await flushPromises()
  expect(remote.stopMock).toHaveBeenCalledExactlyOnceWith("fwd-1")

  // Opening a link from an ALREADY-archived session stays alive while viewing, then cleans up when deleted.
  const archived = await setup({ local: false })
  archived.agents.sessions[sessionId] = {
    id: sessionId,
    title: "Archived Session",
    provider: "claude",
    context: "directory",
    lifecycle: "ready",
    archiveState: "archived",
    lastEventSeq: "2",
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
  }
  await archived.wrapper.get('a[href="http://127.0.0.1:8080/health"]').trigger("click")
  await flushPromises()
  expect(page().find("[data-loopback-open-preview]").exists()).toBe(false)
  expect(actionOrder()).toEqual(["cancel", "external", "copy"])
  await page().get("[data-loopback-open-external]").trigger("click")
  await flushPromises()
  expect(archived.stopMock).not.toHaveBeenCalled()

  delete archived.agents.sessions[sessionId]
  await flushPromises()
  expect(archived.stopMock).toHaveBeenCalledExactlyOnceWith("fwd-1")

  // If external browser launch throws on a freshly started forward, rolls back and stops it immediately.
  const failedLaunch = await setup({ local: false })
  failedLaunch.openExternalMock.mockRejectedValueOnce(new Error("Launch denied"))
  await failedLaunch.wrapper.get('a[href="http://127.0.0.1:8080/health"]').trigger("click")
  await flushPromises()
  await page().get("[data-loopback-open-external]").trigger("click")
  await flushPromises()
  expect(failedLaunch.stopMock).toHaveBeenCalledExactlyOnceWith("fwd-1")

  // Next attempt where ports.start() itself rejects rolls back cleanly so a third attempt succeeds,
  // and if a live forward later dies externally and replacement openExternal rejects, the replacement stops too.
  failedLaunch.startMock.mockRejectedValueOnce(new Error("Tunnel start failed"))
  await page().get("[data-loopback-open-external]").trigger("click")
  await flushPromises()
  expect(page().get("[data-loopback-link-dialog]").text()).toContain("Tunnel start failed")

  await page().get("[data-loopback-open-external]").trigger("click")
  await flushPromises()
  expect(failedLaunch.openExternalMock).toHaveBeenCalledWith("http://127.0.0.1:42002/health")

  failedLaunch.retireForward("fwd-2")
  failedLaunch.openExternalMock.mockRejectedValueOnce(new Error("Replacement launch denied"))
  await failedLaunch.wrapper.get('a[href="http://127.0.0.1:8080/health"]').trigger("click")
  await flushPromises()
  await page().get("[data-loopback-open-external]").trigger("click")
  await flushPromises()
  expect(failedLaunch.stopMock).toHaveBeenCalledWith("fwd-3")
  failedLaunch.wrapper.unmount()

  const localView = await setup({ local: true })
  await localView.wrapper.get('a[href="http://localhost:5173/docs?tab=1#top"]').trigger("click")
  await flushPromises()
  await page().get("[data-loopback-open-external]").trigger("click")
  await flushPromises()
  expect(localView.startMock).not.toHaveBeenCalled()
  expect(localView.openExternalMock).toHaveBeenCalledExactlyOnceWith("http://localhost:5173/docs?tab=1#top")
})

test("pure Web browser without portsApiKey intercepts loopback links with Copy URL fallback and no dead preview button", async () => {
  const writeText = vi.fn(async (_text: string) => {})
  Object.defineProperty(navigator, "clipboard", {
    value: { writeText },
    configurable: true,
  })

  const webView = await setup({ platform: "web", mobile: false, local: false })
  const clickEvent = new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 })
  webView.wrapper.get('a[href="http://localhost:5173/docs?tab=1#top"]').element.dispatchEvent(clickEvent)
  await flushPromises()

  expect(clickEvent.defaultPrevented).toBe(true)
  expect(page().find("[data-loopback-open-preview]").exists()).toBe(false)
  expect(page().get("[data-loopback-link-dialog]").text()).toContain("Web browsers cannot forward loopback ports from remote-box")
  expect(actionOrder()).toEqual(["cancel", "local", "copy"])
  expect(document.activeElement).toBe(page().get("[data-loopback-copy]").element)

  await page().get("[data-loopback-copy]").trigger("click")
  await flushPromises()
  expect(writeText).toHaveBeenCalledExactlyOnceWith("http://localhost:5173/docs?tab=1#top")
  expect(page().get("[data-loopback-copy]").text()).toContain("Copied")

  await page().get("[data-loopback-open-local]").trigger("click")
  await flushPromises()
  expect(webView.openExternalMock).toHaveBeenCalledExactlyOnceWith("http://localhost:5173/docs?tab=1#top")
})

test("workspace-agent surface without sessionId intercepts loopback links, hides Open in preview, forwards externally, and dismisses on room switch", async () => {
  const workspaceAgent = await setup({ local: false, surface: "workspace-agent" })
  await workspaceAgent.wrapper.get('a[href="http://localhost:5173/docs?tab=1#top"]').trigger("click")
  await flushPromises()

  expect(page().find("[data-loopback-open-preview]").exists()).toBe(false)
  expect(actionOrder()).toEqual(["cancel", "external", "copy"])
  expect(document.activeElement).toBe(page().get("[data-loopback-copy]").element)

  await page().get("[data-loopback-open-external]").trigger("click")
  await flushPromises()
  expect(workspaceAgent.openExternalMock).toHaveBeenCalledExactlyOnceWith("http://localhost:42001/docs?tab=1#top")

  // Re-opening dialog and remounting via :key (like WorkspaceEntryView room switch) dismisses the open dialog.
  await workspaceAgent.wrapper.get('a[href="http://localhost:5173/docs?tab=1#top"]').trigger("click")
  await flushPromises()
  expect(page().find("[data-loopback-link-dialog]").exists()).toBe(true)
  workspaceAgent.paneKeyRef.value = "pane-2"
  workspaceAgent.readingIdRef.value = "reading-2"
  await flushPromises()
  expect(page().find("[data-loopback-link-dialog]").exists()).toBe(false)

  disposePinia(workspaceAgent.pinia)
  await flushPromises()
  expect(workspaceAgent.stopMock).toHaveBeenCalledExactlyOnceWith("fwd-1")

  // Local Desktop Workspace Agent uses external/copy wording without mentioning session web preview.
  const localWorkspaceAgent = await setup({ local: true, surface: "workspace-agent" })
  await localWorkspaceAgent.wrapper.get('a[href="http://localhost:5173/docs?tab=1#top"]').trigger("click")
  await flushPromises()
  expect(page().find("[data-loopback-open-preview]").exists()).toBe(false)
  expect(page().get("[data-loopback-link-dialog]").text()).toContain("Open this local loopback address in your system browser, or copy the address.")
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

test("leaves non-loopback links and non-session views untouched", async () => {
  const { wrapper } = await setup({ local: false })
  const externalClick = new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 })
  wrapper.get('a[href="https://example.com/docs"]').element.dispatchEvent(externalClick)
  await flushPromises()
  expect(externalClick.defaultPrevented).toBe(false)
  expect(page().find("[data-loopback-link-dialog]").exists()).toBe(false)
  wrapper.unmount()

  const nonSession = await setup({ inSessionRoute: false, withSessionId: false })
  const event = new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 })
  nonSession.wrapper.get('a[href="http://localhost:5173/docs?tab=1#top"]').element.dispatchEvent(event)
  await flushPromises()
  expect(event.defaultPrevented).toBe(false)
  expect(page().find("[data-loopback-link-dialog]").exists()).toBe(false)
})
