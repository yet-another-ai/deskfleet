import { flushPromises, mount } from "@vue/test-utils"
import { createContainer, provide, start } from "injeca"
import { afterEach, expect, test, vi } from "vitest"
import type { HostApi } from "@deskfleet/client/desktop-api"
import type { FileTarget, FilesApi, FileTransfer } from "@deskfleet/client/files"
import type { IncomingShare, IncomingShareApi } from "@deskfleet/client/incoming-share"
import { getClient } from "@deskfleet/client/platform"
import { createAccountSession, type AccountSession } from "../../composables/useAccountSession.ts"
import { accountSessionKey } from "../../composables/account-session-context.ts"
import { platformClientKey } from "../../composables/usePlatformClient.ts"
import { router } from "../../router/index.ts"
import { incomingShareApiKey, pluginContainerInjectionKey } from "../../sdk/index.ts"
import { agentSnapshot } from "../../test/agent.ts"
import { fakeCentral, machineFixture } from "../../test/central.ts"
import { i18n } from "../../i18n/index.ts"
import { pendingSessionShare, setPendingSessionShare } from "../../services/incoming-share.ts"
import UiField from "../common/UiField.vue"
import ShareTargetDialog from "./ShareTargetDialog.vue"

const share: IncomingShare = {
  id: "share-1",
  createdAt: "2026-12-17T10:00:00.000Z",
  files: [{ id: "file-1", name: "report.pdf", size: 12, mimeType: "application/pdf", path: "/@shared/share-1/report.pdf" }],
}
const twoFiles: IncomingShare = {
  ...share,
  files: [...share.files, { id: "file-2", name: "second.pdf", size: 8, mimeType: "application/pdf", path: "/@shared/share-1/second.pdf" }],
}

let session: AccountSession | undefined
let wrapper: ReturnType<typeof mount> | undefined
afterEach(() => {
  wrapper?.unmount(); wrapper = undefined
  session?.dispose(); session = undefined
  setPendingSessionShare(undefined)
  vi.restoreAllMocks()
})

const transfer = (state: FileTransfer["state"], extra: Partial<FileTransfer> = {}): FileTransfer => ({
  id: "task-1", name: "report.pdf", kind: "file",
  source: { target: { kind: "local" }, path: "/@shared/share-1/report.pdf" },
  destination: { target: { kind: "machine", machineId: "m1", teamId: "team-1" }, path: "/home/ada" },
  state, transferredBytes: 12, totalBytes: 12, bytesPerSecond: 0,
  ...extra,
})

async function setup(options: {
  share?: IncomingShare
  mobile?: boolean
  teams?: { id: string; name: string; role: "owner" | "admin" | "member" }[]
  machines?: ReturnType<typeof machineFixture>[]
  listPath?: (target: FileTarget) => string
  enqueueImpl?: FilesApi["enqueue"]
  sessionsByMachine?: Record<string, Array<{ id: string; title: string }>>
} = {}) {
  const fake = fakeCentral({
    machines: options.machines ?? [machineFixture("m1", "team-1", "Studio")],
    ...(options.teams ? { teams: options.teams } : {}),
  })
  fake.central.sessions = vi.fn(async (_teamId, machineId) =>
    (options.sessionsByMachine?.[machineId] ?? [{ id: "30", title: "Fix tests" }]).map(entry => ({
      session: { ...agentSnapshot().session, id: entry.id, title: entry.title, updatedAt: "2026-12-17T09:00:00.000Z" },
      turns: [], permissions: [], elicitations: [],
    })))
  session = createAccountSession(fake.central)
  await flushPromises()
  const listeners = new Set<(transfers: FileTransfer[]) => void>()
  let currentTransfers: FileTransfer[] = []
  const files = {
    list: vi.fn<FilesApi["list"]>(async target => ({ path: options.listPath?.(target) ?? "/home/ada", parentPath: null, homePath: "/home/ada", roots: [], entries: [] })),
    enqueue: vi.fn<FilesApi["enqueue"]>(options.enqueueImpl ?? (async () => "task-1")),
    transfers: vi.fn<FilesApi["transfers"]>(async () => currentTransfers),
    cancel: vi.fn<FilesApi["cancel"]>(async () => {}),
    retry: vi.fn<FilesApi["retry"]>(async () => {}),
    onChanged: vi.fn<FilesApi["onChanged"]>(listener => { listeners.add(listener); return () => { listeners.delete(listener) } }),
  } as unknown as FilesApi
  const discard = vi.fn(async () => {})
  const incomingShare: IncomingShareApi = { takePending: vi.fn(async () => undefined), discard, onPending: vi.fn(() => () => {}) }
  const container = createContainer()
  provide(container, incomingShareApiKey, () => incomingShare)
  await start(container)
  const host = { ...getClient(), files, central: fake.central, locale: "en-US", ...(options.mobile ? { mobile: true } : {}) } as HostApi
  wrapper = mount(ShareTargetDialog, {
    props: { share: options.share ?? share },
    attachTo: document.body,
    global: {
      plugins: [i18n],
      provide: {
        [accountSessionKey as symbol]: session,
        [platformClientKey as symbol]: host,
        [pluginContainerInjectionKey as symbol]: container,
      },
    },
  })
  return {
    wrapper,
    files,
    fake,
    discard,
    emitTransfers: (list: FileTransfer[]) => { currentTransfers = list; for (const listener of [...listeners]) listener(list) },
  }
}

test("presents both share features and sends files to a machine's default folder", async () => {
  const { files, discard, emitTransfers } = await setup()
  expect(document.querySelector('[data-share-feature="machine"]')?.textContent).toContain("Send to machine")
  expect(document.querySelector('[data-share-feature="session"]')?.textContent).toContain("Attach to session…")
  expect(files.list).not.toHaveBeenCalled()

  document.querySelector<HTMLButtonElement>('[data-share-feature="machine"]')!.click()
  await vi.waitFor(() => expect(document.querySelector("[data-share-path]")?.textContent).toBe("/home/ada"))
  document.querySelector<HTMLButtonElement>("[data-share-send]")!.click()
  await vi.waitFor(() => expect(files.enqueue).toHaveBeenCalledExactlyOnceWith({
    source: { target: { kind: "local" }, path: "/@shared/share-1/report.pdf" },
    destination: { target: { kind: "machine", machineId: "m1", teamId: "team-1" }, path: "/home/ada" },
    kind: "file",
  }))
  emitTransfers([transfer("completed")])
  await vi.waitFor(() => expect(document.body.textContent).toContain("Files sent to the destination folder."))
  expect(discard).toHaveBeenCalledExactlyOnceWith("share-1")
})

test("keeps share staged across background retries and discards on completion", async () => {
  const { discard, emitTransfers } = await setup()
  document.querySelector<HTMLButtonElement>('[data-share-feature="machine"]')!.click()
  await vi.waitFor(() => expect(document.querySelector("[data-share-path]")).toBeTruthy())
  document.querySelector<HTMLButtonElement>("[data-share-send]")!.click()
  await vi.waitFor(() => expect(document.querySelector("[data-share-close]")).toBeTruthy())
  emitTransfers([transfer("transferring")])
  document.querySelector<HTMLButtonElement>("[data-share-close]")!.click()
  await vi.waitFor(() => expect(wrapper?.emitted("close")).toBeTruthy())
  expect(discard).not.toHaveBeenCalled()
  emitTransfers([transfer("failed", { error: "Temporary disconnect" })])
  await flushPromises()
  expect(discard).not.toHaveBeenCalled()
  emitTransfers([transfer("completed")])
  await vi.waitFor(() => expect(discard).toHaveBeenCalledExactlyOnceWith("share-1"))
})

test("routes to exact (machineId, sessionId) when machines share numeric session IDs", async () => {
  const { wrapper: dialog, files } = await setup({
    machines: [machineFixture("m1", "team-1", "Studio"), machineFixture("m2", "team-1", "Windows VM")],
    sessionsByMachine: { m1: [{ id: "1", title: "Studio session" }], m2: [{ id: "1", title: "Windows session" }] },
  })
  const push = vi.spyOn(router, "push").mockResolvedValue(undefined)
  document.querySelector<HTMLButtonElement>('[data-share-feature="session"]')!.click()
  await vi.waitFor(() => expect(document.querySelector('[data-share-session-machine-id="m2"][data-share-session-id="1"]')).toBeTruthy())
  document.querySelector<HTMLButtonElement>('[data-share-session-machine-id="m2"][data-share-session-id="1"]')!.click()
  await dialog.findComponent(UiField).find("input").setValue("Please review")
  await flushPromises()
  document.querySelector<HTMLButtonElement>("[data-share-send]")!.click()
  await vi.waitFor(() => expect(pendingSessionShare.value).toMatchObject({ shareId: "share-1", teamId: "team-1", machineId: "m2", sessionId: "1", message: "Please review" }))
  expect(push).toHaveBeenCalledExactlyOnceWith({ name: "session", params: { sessionId: "1" }, query: { machine: "m2", team: "team-1" } })
  expect(files.enqueue).not.toHaveBeenCalled()
})

test("skips default folder query for offline machines", async () => {
  const { files } = await setup({ machines: [{ ...machineFixture("m1", "team-1", "Offline Mac"), online: false }] })
  document.querySelector<HTMLButtonElement>('[data-share-feature="machine"]')!.click()
  await flushPromises()
  expect(document.body.textContent).toContain("This machine is offline")
  expect(files.list).not.toHaveBeenCalled()
})

test("mobile uses a bottom sheet drawer, resolves conflicts, and stays closable on conflict", async () => {
  const { files, emitTransfers } = await setup({ mobile: true })
  expect(document.querySelector(".bottom-sheet")).toBeTruthy()
  document.querySelector<HTMLButtonElement>('[data-share-feature="machine"]')!.click()
  await vi.waitFor(() => expect(document.querySelector("[data-share-path]")).toBeTruthy())
  document.querySelector<HTMLButtonElement>("[data-share-send-mobile]")!.click()
  await vi.waitFor(() => expect(document.querySelector("[data-share-progress]")).toBeTruthy())
  expect(document.querySelector("[data-share-close]")).toBeNull()

  emitTransfers([transfer("conflict", { error: "File already exists" })])
  await vi.waitFor(() => expect(document.body.textContent).toContain("Keep both"))
  expect(document.querySelector("[data-share-close]")).toBeTruthy()
  Array.from(document.querySelectorAll("button")).find(b => b.textContent?.trim() === "Keep both")!.click()
  await vi.waitFor(() => expect(files.retry).toHaveBeenCalledWith("task-1", "rename"))
})

test("mobile stays closable when enqueue fails partway through", async () => {
  let count = 0
  await setup({
    mobile: true,
    share: twoFiles,
    enqueueImpl: async () => { if (++count === 1) return "task-1"; throw new Error("Queue rejected") },
  })
  document.querySelector<HTMLButtonElement>('[data-share-feature="machine"]')!.click()
  await vi.waitFor(() => expect(document.querySelector("[data-share-path]")).toBeTruthy())
  document.querySelector<HTMLButtonElement>("[data-share-send-mobile]")!.click()
  await vi.waitFor(() => expect(document.body.textContent).toContain("Queue rejected"))
  expect(document.querySelector("[data-share-close]")).toBeTruthy()
})

test("a mobile share can cancel a queued file while the first file is still cleaning up", async () => {
  let id = 0
  const { files, emitTransfers } = await setup({ mobile: true, share: twoFiles, enqueueImpl: async () => `task-${++id}` })
  const cleanup = Promise.withResolvers<void>()
  vi.mocked(files.cancel).mockReturnValueOnce(cleanup.promise)
  document.querySelector<HTMLButtonElement>('[data-share-feature="machine"]')!.click()
  await vi.waitFor(() => expect(document.querySelector("[data-share-path]")).toBeTruthy())
  document.querySelector<HTMLButtonElement>("[data-share-send-mobile]")!.click()
  await vi.waitFor(() => expect(files.transfers).toHaveBeenCalledOnce())
  const queued = transfer("queued", { id: "task-2", name: "second.pdf", transferredBytes: 0, totalBytes: null })
  const action = (id: number) => document.querySelector<HTMLButtonElement>(`[data-transfer-id="task-${id}"] button`)!
  emitTransfers([transfer("transferring"), queued])
  await flushPromises()
  action(1).click()
  emitTransfers([transfer("cancelled"), queued])
  await flushPromises()
  expect(action(1).disabled).toBe(true)
  action(2).click()
  expect(vi.mocked(files.cancel).mock.calls).toEqual([["task-1"], ["task-2"]])
  cleanup.resolve()
  await flushPromises()
  action(1).click()
  expect(files.retry).toHaveBeenCalledWith("task-1", undefined)
})

test("account reset dismisses a mobile share and does not enqueue the next file on the new account", async () => {
  const first = Promise.withResolvers<string>()
  const { fake, files, discard, emitTransfers } = await setup({
    mobile: true, share: twoFiles, enqueueImpl: () => first.promise,
  })
  document.querySelector<HTMLButtonElement>('[data-share-feature="machine"]')!.click()
  await vi.waitFor(() => expect(document.querySelector("[data-share-path]")).toBeTruthy())
  document.querySelector<HTMLButtonElement>("[data-share-send-mobile]")!.click()
  await vi.waitFor(() => expect(files.enqueue).toHaveBeenCalledOnce())
  emitTransfers([transfer("transferring")])
  fake.emit({ type: "accountChanged" })
  first.resolve("task-1")
  await flushPromises()
  expect(files.enqueue).toHaveBeenCalledOnce()
  await vi.waitFor(() => expect(wrapper?.emitted("close")).toHaveLength(1))
  wrapper?.unmount()
  wrapper = undefined
  expect(discard).toHaveBeenCalledExactlyOnceWith(share.id)
})

test("resetting the queue after enqueue releases a mobile share even if the sheet cannot be closed manually", async () => {
  const { files, discard, emitTransfers } = await setup({ mobile: true })
  document.querySelector<HTMLButtonElement>('[data-share-feature="machine"]')!.click()
  await vi.waitFor(() => expect(document.querySelector("[data-share-path]")).toBeTruthy())
  document.querySelector<HTMLButtonElement>("[data-share-send-mobile]")!.click()
  await vi.waitFor(() => expect(files.transfers).toHaveBeenCalledOnce())
  emitTransfers([transfer("transferring")])
  await vi.waitFor(() => expect(document.querySelector("[data-transfer-id]")).toBeTruthy())
  expect(document.querySelector("[data-share-close]")).toBeNull()
  emitTransfers([])
  await vi.waitFor(() => expect(wrapper?.emitted("close")).toHaveLength(1))
  expect(discard).toHaveBeenCalledExactlyOnceWith(share.id)
})

test("switching teams reloads machines and default folder", async () => {
  const { fake } = await setup({
    teams: [{ id: "team-1", name: "Core Engineering", role: "owner" }, { id: "team-2", name: "Research", role: "member" }],
    machines: [machineFixture("m1", "team-1", "Studio"), machineFixture("m2", "team-2", "Lab")],
    listPath: target => target.kind === "machine" && target.machineId === "m2" ? "/srv/research" : "/home/ada",
  })
  document.querySelector<HTMLButtonElement>('[data-share-feature="machine"]')!.click()
  await vi.waitFor(() => expect(document.querySelector("[data-share-path]")?.textContent).toBe("/home/ada"))
  document.querySelector<HTMLButtonElement>('button[aria-label="Change team"]')!.click()
  await vi.waitFor(() => expect(document.querySelector('[data-share-team-id="team-2"]')).toBeTruthy())
  document.querySelector<HTMLButtonElement>('[data-share-team-id="team-2"]')!.click()
  await vi.waitFor(() => expect(document.querySelector("[data-share-path]")?.textContent).toBe("/srv/research"))
  expect(fake.central.machines).toHaveBeenLastCalledWith("team-2")
})

test.each(["success", "failure"])("a late folder %s for the same machine in another Team cannot change a share", async outcome => {
  const { files } = await setup({
    share: twoFiles,
    teams: [{ id: "team-1", name: "Engineering", role: "owner" }, { id: "team-2", name: "Research", role: "member" }],
    machines: [machineFixture("m1", "team-1", "Studio"), machineFixture("m1", "team-2", "Studio")],
  })
  const first = Promise.withResolvers<Awaited<ReturnType<FilesApi["list"]>>>()
  vi.mocked(files.list).mockImplementation(async target => target.kind === "machine" && target.teamId === "team-1"
    ? first.promise
    : { path: "/srv/research", parentPath: null, homePath: "/", roots: [], entries: [] })
  document.querySelector<HTMLButtonElement>('[data-share-feature="machine"]')!.click()
  await vi.waitFor(() => expect(files.list).toHaveBeenCalledWith({ kind: "machine", teamId: "team-1", machineId: "m1" }))
  document.querySelector<HTMLButtonElement>('button[aria-label="Change team"]')!.click()
  await vi.waitFor(() => expect(document.querySelector('[data-share-team-id="team-2"]')).toBeTruthy())
  document.querySelector<HTMLButtonElement>('[data-share-team-id="team-2"]')!.click()
  await vi.waitFor(() => expect(document.querySelector("[data-share-path]")?.textContent).toBe("/srv/research"))
  if (outcome === "success") first.resolve({ path: "/srv/engineering", parentPath: null, homePath: "/", roots: [], entries: [] })
  else first.reject(new Error("Old registration unavailable"))
  await flushPromises()
  expect(document.querySelector("[data-share-path]")?.textContent).toBe("/srv/research")
  expect(document.body.textContent).not.toContain("Old registration unavailable")
  document.querySelector<HTMLButtonElement>("[data-share-send]")!.click()
  await flushPromises()
  const destination = { target: { kind: "machine", machineId: "m1", teamId: "team-2" }, path: "/srv/research" }
  expect(vi.mocked(files.enqueue).mock.calls.map(([job]) => job.destination)).toEqual([destination, destination])
})
