import { flushPromises, mount } from "@vue/test-utils"
import { createContainer, provide, start } from "injeca"
import { createPinia, disposePinia } from "pinia"
import { afterEach, expect, test, vi } from "vitest"
import { ref } from "vue"
import { createMemoryHistory, createRouter } from "vue-router"
import type { AccountSession } from "../composables/useAccountSession.ts"
import { accountSessionKey } from "../composables/account-session-context.ts"
import { platformClientKey } from "../composables/usePlatformClient.ts"
import { windowHeaderActionsTargetKey } from "../components/chrome/windowHeaderActions.ts"
import { i18n } from "../i18n/index.ts"
import { incomingShareApiKey, pluginContainerInjectionKey } from "../sdk/index.ts"
import { useAgentSessionsStore } from "../stores/agent-sessions.ts"
import { agentSnapshot } from "../test/agent.ts"
import { getClient } from "@deskfleet/client/platform"
import type { DeskfleetDesktopApi } from "@deskfleet/client/desktop-api"
import type { IncomingShareApi } from "@deskfleet/client/incoming-share"
import { setPendingSessionShare } from "../services/pending-session-share.ts"
import SessionView from "./SessionView.vue"

const cleanup: (() => void)[] = []
afterEach(() => {
  for (const dispose of cleanup.splice(0).reverse()) dispose()
  setPendingSessionShare(undefined)
})

test("streams shared files via uploadAttachment, submits without clearing existing draft, and discards staging", async () => {
  const pinia = createPinia()
  cleanup.push(() => disposePinia(pinia))
  const agents = useAgentSessionsStore(pinia)
  vi.spyOn(agents, "open").mockResolvedValue()
  agents.drafts["30"] = "Unsent draft in progress"
  const submit = vi.spyOn(agents, "submit").mockResolvedValue({ operationId: "operation" } as never)
  agents.views["30"] = {
    snapshot: { ...agentSnapshot(), session: { ...agentSnapshot().session, id: "30" } },
    events: [], loading: false, error: null, historySeq: "0", snapshotSeq: "0",
  }
  const router = createRouter({ history: createMemoryHistory(), routes: [{ path: "/sessions/:sessionId", name: "session", component: SessionView }] })
  await router.push("/sessions/30")
  const discard = vi.fn(async () => {})
  const incomingShare: IncomingShareApi = {
    takePending: vi.fn(async () => undefined),
    discard,
    onPending: vi.fn(() => () => {}),
  }
  const container = createContainer()
  provide(container, incomingShareApiKey, () => incomingShare)
  await start(container)
  const uploadAttachment = vi.fn(async () => ({ path: "/attachments/notes.txt", uri: "file:///attachments/notes.txt", name: "notes.txt", size: 5 }))
  const files = { ...getClient().files, uploadAttachment }
  const client = {
    ...getClient(),
    target: { id: "m1", teamId: "team-1", local: true },
    files,
  } as unknown as DeskfleetDesktopApi
  const account = {
    teamId: ref("team-1"),
    machines: ref([]),
    localMachineId: ref(undefined),
  } as unknown as AccountSession
  setPendingSessionShare({
    shareId: "share-1",
    teamId: "team-1",
    machineId: "m1",
    sessionId: "30",
    files: [{ id: "file-1", name: "notes.txt", size: 5, mimeType: "text/plain", path: "/@shared/share-1/notes.txt" }],
    message: "Please review",
  })
  const view = mount(SessionView, {
    props: { sessionId: "30" },
    attachTo: document.body,
    global: {
      plugins: [pinia, router, i18n],
      provide: {
        [platformClientKey as symbol]: client,
        [accountSessionKey as symbol]: account,
        [windowHeaderActionsTargetKey as symbol]: null,
        [pluginContainerInjectionKey as symbol]: container,
      },
      stubs: {
        SessionConversationPane: { template: '<main><slot :focused-entry="undefined" /><slot name="notices" /></main>' },
      },
    },
  })
  cleanup.push(() => view.unmount())
  await flushPromises()
  await vi.waitFor(() => expect(submit).toHaveBeenCalledOnce())
  expect(uploadAttachment).toHaveBeenCalledExactlyOnceWith({
    target: { kind: "machine", machineId: "m1", teamId: "team-1" },
    sessionId: "30",
    name: "notes.txt",
    source: { target: { kind: "local" }, path: "/@shared/share-1/notes.txt" },
  })
  expect(submit).toHaveBeenCalledExactlyOnceWith("30", [
    { type: "resource_link", uri: "file:///attachments/notes.txt", name: "notes.txt", mimeType: "text/plain", size: 5 },
    { type: "text", text: "Please review" },
  ], "backlog", undefined, null)
  expect(agents.drafts["30"]).toBe("Unsent draft in progress")
  expect(discard).toHaveBeenCalledExactlyOnceWith("share-1")
})

test("discards staged share even when attachment upload fails", async () => {
  const pinia = createPinia()
  cleanup.push(() => disposePinia(pinia))
  const agents = useAgentSessionsStore(pinia)
  vi.spyOn(agents, "open").mockResolvedValue()
  agents.views["30"] = {
    snapshot: { ...agentSnapshot(), session: { ...agentSnapshot().session, id: "30" } },
    events: [], loading: false, error: null, historySeq: "0", snapshotSeq: "0",
  }
  const router = createRouter({ history: createMemoryHistory(), routes: [{ path: "/sessions/:sessionId", name: "session", component: SessionView }] })
  await router.push("/sessions/30")
  const discard = vi.fn(async () => {})
  const incomingShare: IncomingShareApi = {
    takePending: vi.fn(async () => undefined),
    discard,
    onPending: vi.fn(() => () => {}),
  }
  const container = createContainer()
  provide(container, incomingShareApiKey, () => incomingShare)
  await start(container)
  const uploadAttachment = vi.fn(async () => { throw new Error("Upload interrupted") })
  const client = {
    ...getClient(),
    target: { id: "m1", teamId: "team-1", local: true },
    files: { ...getClient().files, uploadAttachment },
  } as unknown as DeskfleetDesktopApi
  const account = {
    teamId: ref("team-1"),
    machines: ref([]),
    localMachineId: ref(undefined),
  } as unknown as AccountSession
  setPendingSessionShare({
    shareId: "share-2",
    teamId: "team-1",
    machineId: "m1",
    sessionId: "30",
    files: [{ id: "file-1", name: "notes.txt", size: 5, mimeType: "text/plain", path: "/@shared/share-2/notes.txt" }],
    message: "Please review",
  })
  const view = mount(SessionView, {
    props: { sessionId: "30" },
    attachTo: document.body,
    global: {
      plugins: [pinia, router, i18n],
      provide: {
        [platformClientKey as symbol]: client,
        [accountSessionKey as symbol]: account,
        [windowHeaderActionsTargetKey as symbol]: null,
        [pluginContainerInjectionKey as symbol]: container,
      },
      stubs: {
        SessionConversationPane: { template: '<main><slot :focused-entry="undefined" /><slot name="notices" /></main>' },
      },
    },
  })
  cleanup.push(() => view.unmount())
  await flushPromises()
  await vi.waitFor(() => expect(discard).toHaveBeenCalledExactlyOnceWith("share-2"))
})
