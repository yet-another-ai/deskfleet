import { flushPromises, mount } from "@vue/test-utils"
import { createContainer, provide, start } from "injeca"
import { createPinia, disposePinia } from "pinia"
import { afterEach, expect, test, vi } from "vitest"
import { ref } from "vue"
import { createMemoryHistory, createRouter } from "vue-router"
import type { DeskfleetDesktopApi } from "@deskfleet/client/desktop-api"
import type { IncomingShareApi } from "@deskfleet/client/incoming-share"
import { getClient } from "@deskfleet/client/platform"
import { windowHeaderActionsTargetKey } from "../components/chrome/windowHeaderActions.ts"
import { accountSessionKey } from "../composables/account-session-context.ts"
import type { AccountSession } from "../composables/useAccountSession.ts"
import { platformClientKey } from "../composables/usePlatformClient.ts"
import { i18n } from "../i18n/index.ts"
import { incomingShareApiKey, pluginContainerInjectionKey } from "../sdk/index.ts"
import { pendingSessionShare, setPendingSessionShare } from "../services/incoming-share.ts"
import { useAgentSessionsStore } from "../stores/agent-sessions.ts"
import { agentSnapshot } from "../test/agent.ts"
import SessionView from "./SessionView.vue"

const cleanup: (() => void)[] = []
afterEach(() => {
  for (const dispose of cleanup.splice(0).reverse()) dispose()
  setPendingSessionShare(undefined)
})

async function mountSessionView(options: {
  shareId: string
  uploadAttachment: ReturnType<typeof vi.fn>
  draft?: string
  message?: string
}) {
  const pinia = createPinia()
  cleanup.push(() => disposePinia(pinia))
  const agents = useAgentSessionsStore(pinia)
  vi.spyOn(agents, "open").mockResolvedValue()
  if (options.draft) agents.drafts["30"] = options.draft
  const submit = vi.spyOn(agents, "submit").mockResolvedValue({ operationId: "operation" } as never)
  agents.views["30"] = {
    snapshot: { ...agentSnapshot(), session: { ...agentSnapshot().session, id: "30" } },
    events: [], loading: false, error: null, historySeq: "0", snapshotSeq: "0",
  }
  const router = createRouter({ history: createMemoryHistory(), routes: [{ path: "/sessions/:sessionId", name: "session", component: SessionView }] })
  await router.push("/sessions/30")
  const discard = vi.fn(async () => {})
  const incomingShare: IncomingShareApi = { takePending: vi.fn(async () => undefined), discard, onPending: vi.fn(() => () => {}) }
  const container = createContainer()
  provide(container, incomingShareApiKey, () => incomingShare)
  await start(container)
  const client = { ...getClient(), target: { id: "m1", teamId: "team-1", local: true }, files: { ...getClient().files, uploadAttachment: options.uploadAttachment } } as unknown as DeskfleetDesktopApi
  const account = { teamId: ref("team-1"), machines: ref([]), localMachineId: ref(undefined) } as unknown as AccountSession
  setPendingSessionShare({
    shareId: options.shareId,
    teamId: "team-1",
    machineId: "m1",
    sessionId: "30",
    files: [{ id: "file-1", name: "notes.txt", size: 5, mimeType: "text/plain", path: `/@shared/${options.shareId}/notes.txt` }],
    message: options.message ?? "Please review",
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
      stubs: { SessionConversationPane: { template: '<main><slot :focused-entry="undefined" /><slot name="notices" /></main>' } },
    },
  })
  cleanup.push(() => view.unmount())
  await flushPromises()
  return { agents, submit, discard, view }
}

test("streams shared files via uploadAttachment, preserves existing draft, and discards staging", async () => {
  const uploadAttachment = vi.fn(async () => ({ path: "/attachments/notes.txt", uri: "file:///attachments/notes.txt", name: "notes.txt", size: 5 }))
  const { agents, submit, discard } = await mountSessionView({ shareId: "share-1", uploadAttachment, draft: "Unsent draft in progress" })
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

test("submits captionless shared files as attachment-only content and discards staging after success", async () => {
  const uploadAttachment = vi.fn(async () => ({ path: "/attachments/notes.txt", uri: "file:///attachments/notes.txt", name: "notes.txt", size: 5 }))
  const { submit, discard } = await mountSessionView({ shareId: "share-captionless", uploadAttachment, message: "" })
  await vi.waitFor(() => expect(submit).toHaveBeenCalledOnce())
  expect(submit).toHaveBeenCalledExactlyOnceWith("30", [
    { type: "resource_link", uri: "file:///attachments/notes.txt", name: "notes.txt", mimeType: "text/plain", size: 5 },
  ], "backlog", undefined, null)
  expect(discard).toHaveBeenCalledExactlyOnceWith("share-captionless")
})

test("retains staged share when attachment upload fails and offers retry or discard", async () => {
  const uploadAttachment = vi.fn(async (): Promise<{ path: string; uri: string; name: string; size: number }> => {
    throw new Error("Upload interrupted")
  })
  const { discard, view, submit } = await mountSessionView({ shareId: "share-2", uploadAttachment })
  await vi.waitFor(() => expect(view.get("[data-share-failed]").text()).toContain("Upload interrupted"))
  expect(submit).not.toHaveBeenCalled()
  expect(discard).not.toHaveBeenCalled()
  expect(view.find("[data-share-retry]").exists()).toBe(true)
  expect(view.find("[data-share-discard]").exists()).toBe(true)

  uploadAttachment.mockResolvedValueOnce({ path: "/attachments/notes.txt", uri: "file:///attachments/notes.txt", name: "notes.txt", size: 5 })
  await view.get("[data-share-retry]").trigger("click")
  await flushPromises()
  await vi.waitFor(() => expect(submit).toHaveBeenCalledOnce())
  expect(discard).toHaveBeenCalledExactlyOnceWith("share-2")
})

test("discarding a failed share removes staging without submitting", async () => {
  const uploadAttachment = vi.fn(async (): Promise<{ path: string; uri: string; name: string; size: number }> => {
    throw new Error("Upload interrupted")
  })
  const { discard, view, submit } = await mountSessionView({ shareId: "share-3", uploadAttachment })
  await vi.waitFor(() => expect(view.find("[data-share-discard]").exists()).toBe(true))
  await view.get("[data-share-discard]").trigger("click")
  await flushPromises()
  expect(discard).toHaveBeenCalledExactlyOnceWith("share-3")
  expect(submit).not.toHaveBeenCalled()
  expect(view.find("[data-share-retry]").exists()).toBe(false)
})

test("a later share discards the previous failed share's staging", async () => {
  const uploadAttachment = vi.fn(async (): Promise<{ path: string; uri: string; name: string; size: number }> => {
    throw new Error("Upload interrupted")
  })
  const { discard, view, submit } = await mountSessionView({ shareId: "share-old", uploadAttachment })
  await vi.waitFor(() => expect(view.find("[data-share-failed]").exists()).toBe(true))
  expect(discard).not.toHaveBeenCalled()

  uploadAttachment.mockResolvedValueOnce({ path: "/attachments/notes.txt", uri: "file:///attachments/notes.txt", name: "notes.txt", size: 5 })
  setPendingSessionShare({
    shareId: "share-new",
    teamId: "team-1",
    machineId: "m1",
    sessionId: "30",
    files: [{ id: "file-2", name: "notes.txt", size: 5, mimeType: "text/plain", path: "/@shared/share-new/notes.txt" }],
    message: "Retry with a new share",
  })
  await flushPromises()
  await vi.waitFor(() => expect(submit).toHaveBeenCalledOnce())
  expect(discard).toHaveBeenCalledWith("share-old")
  expect(discard).toHaveBeenCalledWith("share-new")
  expect(view.find("[data-share-failed]").exists()).toBe(false)
})

test("in-flight share failure requeues when nothing newer is pending", async () => {
  let rejectUpload!: (error: Error) => void
  const uploadAttachment = vi.fn(() => new Promise<never>((_, reject) => { rejectUpload = reject }))
  const { discard, view, submit } = await mountSessionView({ shareId: "share-leave", uploadAttachment })
  await vi.waitFor(() => expect(uploadAttachment).toHaveBeenCalledOnce())
  await view.setProps({ sessionId: "31" })
  await flushPromises()
  rejectUpload(new Error("Upload interrupted"))
  await flushPromises()
  expect(submit).not.toHaveBeenCalled()
  expect(discard).not.toHaveBeenCalled()
  expect(pendingSessionShare.value?.shareId).toBe("share-leave")
})

test("in-flight share failure discards staging when a newer share is already pending", async () => {
  let rejectUpload!: (error: Error) => void
  const uploadAttachment = vi.fn(() => new Promise<never>((_, reject) => { rejectUpload = reject }))
  const { discard, view, submit } = await mountSessionView({ shareId: "share-old-inflight", uploadAttachment })
  await vi.waitFor(() => expect(uploadAttachment).toHaveBeenCalledOnce())
  setPendingSessionShare({
    shareId: "share-newer",
    teamId: "team-1",
    machineId: "m1",
    sessionId: "30",
    files: [{ id: "file-2", name: "notes.txt", size: 5, mimeType: "text/plain", path: "/@shared/share-newer/notes.txt" }],
    message: "Newer share",
  })
  await view.setProps({ sessionId: "31" })
  await flushPromises()
  rejectUpload(new Error("Upload interrupted"))
  await flushPromises()
  expect(submit).not.toHaveBeenCalled()
  expect(discard).toHaveBeenCalledWith("share-old-inflight")
  expect(pendingSessionShare.value?.shareId).toBe("share-newer")
})

test("shows share recovery without a session location", async () => {
  const uploadAttachment = vi.fn(async (): Promise<{ path: string; uri: string; name: string; size: number }> => {
    throw new Error("Upload interrupted")
  })
  const { view } = await mountSessionView({ shareId: "share-no-location", uploadAttachment })
  await vi.waitFor(() => expect(view.get("[data-share-failed]").text()).toContain("Upload interrupted"))
  expect(view.find("[data-share-retry]").exists()).toBe(true)
  expect(view.find("[data-share-discard]").exists()).toBe(true)
})
