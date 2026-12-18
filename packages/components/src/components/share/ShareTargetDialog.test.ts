import { flushPromises, mount } from "@vue/test-utils"
import { afterEach, expect, test, vi } from "vitest"
import type { HostApi } from "@deskfleet/client/desktop-api"
import type { FileTarget, FilesApi, FileTransfer } from "@deskfleet/client/files"
import type { IncomingShare } from "@deskfleet/client/incoming-share"
import { getClient } from "@deskfleet/client/platform"
import { createAccountSession, type AccountSession } from "../../composables/useAccountSession.ts"
import { accountSessionKey } from "../../composables/account-session-context.ts"
import { platformClientKey } from "../../composables/usePlatformClient.ts"
import { router } from "../../router/index.ts"
import { agentSnapshot } from "../../test/agent.ts"
import { fakeCentral, machineFixture } from "../../test/central.ts"
import { i18n } from "../../i18n/index.ts"
import { pendingSessionShare, setPendingSessionShare } from "../../services/pending-session-share.ts"
import UiField from "../common/UiField.vue"
import ShareTargetDialog from "./ShareTargetDialog.vue"

const share: IncomingShare = {
  id: "share-1",
  createdAt: "2026-12-17T10:00:00.000Z",
  files: [{ id: "file-1", name: "report.pdf", size: 12, mimeType: "application/pdf", path: "/Documents/Shared/share-1/report.pdf" }],
}

let session: AccountSession | undefined
let wrapper: ReturnType<typeof mount> | undefined
afterEach(() => {
  wrapper?.unmount(); wrapper = undefined
  session?.dispose(); session = undefined
  setPendingSessionShare(undefined)
  vi.restoreAllMocks()
})

function transfer(state: FileTransfer["state"]): FileTransfer {
  return {
    id: "task-1", name: "report.pdf", kind: "file",
    source: { target: { kind: "local" }, path: "/Documents/Shared/share-1/report.pdf" },
    destination: { target: { kind: "machine", machineId: "m1", teamId: "team-1" }, path: "/home/ada" },
    state, transferredBytes: 12, totalBytes: 12, bytesPerSecond: 0,
  }
}

async function setup(options: {
  share?: IncomingShare
  mobile?: boolean
  teams?: { id: string; name: string; role: "owner" | "admin" | "member" }[]
  machines?: ReturnType<typeof machineFixture>[]
  listPath?: (target: FileTarget) => string
} = {}) {
  const fake = fakeCentral({
    machines: options.machines ?? [machineFixture("m1", "team-1", "Studio")],
    ...(options.teams ? { teams: options.teams } : {}),
  })
  fake.central.sessions = vi.fn(async () => [{ session: { ...agentSnapshot().session, id: "30", title: "Fix tests", updatedAt: "2026-12-17T09:00:00.000Z" }, turns: [], permissions: [], elicitations: [] }])
  session = createAccountSession(fake.central)
  await flushPromises()
  const listeners = new Set<(transfers: FileTransfer[]) => void>()
  const files = {
    list: vi.fn<FilesApi["list"]>(async target => ({ path: options.listPath?.(target) ?? "/home/ada", parentPath: null, homePath: "/home/ada", roots: [], entries: [] })),
    enqueue: vi.fn<FilesApi["enqueue"]>(async () => "task-1"),
    transfers: vi.fn<FilesApi["transfers"]>(async () => []),
    cancel: vi.fn<FilesApi["cancel"]>(async () => {}),
    retry: vi.fn<FilesApi["retry"]>(async () => {}),
    onChanged: vi.fn<FilesApi["onChanged"]>(listener => { listeners.add(listener); return () => { listeners.delete(listener) } }),
  } as unknown as FilesApi
  const discard = vi.fn(async () => {})
  const host = {
    ...getClient(), files, central: fake.central, locale: "en-US",
    ...(options.mobile ? { mobile: true } : {}),
    incomingShare: { takePending: vi.fn(), readFile: vi.fn(), discard, onPending: vi.fn(() => () => {}) },
  } as HostApi
  wrapper = mount(ShareTargetDialog, {
    props: { share: options.share ?? share },
    attachTo: document.body,
    global: {
      plugins: [i18n],
      provide: {
        [accountSessionKey as symbol]: session,
        [platformClientKey as symbol]: host,
      },
    },
  })
  return {
    wrapper,
    files,
    fake,
    discard,
    emitTransfers: (list: FileTransfer[]) => { for (const listener of [...listeners]) listener(list) },
  }
}

test("presents two share features before choosing a destination", async () => {
  await setup()
  expect(document.body.textContent).toContain("Share to DeskFleet")
  expect(document.querySelector('[data-share-feature="machine"]')?.textContent).toContain("Send to machine")
  expect(document.querySelector('[data-share-feature="session"]')?.textContent).toContain("Attach to session…")
})

test("sends files to the machine's default sharing folder and discards after the queue completes", async () => {
  const { files, discard, emitTransfers } = await setup()
  await vi.waitFor(() => expect(files.list).not.toHaveBeenCalled())
  document.querySelector<HTMLButtonElement>('[data-share-feature="machine"]')!.click()
  await vi.waitFor(() => expect(document.querySelector('[data-share-path]')?.textContent).toBe("/home/ada"))
  expect(document.body.textContent).toContain("Files will be sent to the default folder for sharing.")
  document.querySelector<HTMLButtonElement>("[data-share-send]")!.click()
  await vi.waitFor(() => expect(files.enqueue).toHaveBeenCalledOnce())
  expect(files.enqueue).toHaveBeenCalledWith({
    source: { target: { kind: "local" }, path: "/Documents/Shared/share-1/report.pdf" },
    destination: { target: { kind: "machine", machineId: "m1", teamId: "team-1" }, path: "/home/ada" },
    kind: "file",
  })
  await vi.waitFor(() => expect(document.body.textContent).toContain("Sending to Studio"))
  emitTransfers([transfer("completed")])
  await vi.waitFor(() => expect(document.body.textContent).toContain("Files sent to the transfer queue."))
  expect(files.enqueue).toHaveBeenCalledOnce()
  expect(discard).toHaveBeenCalledExactlyOnceWith("share-1")
})

test("keeps the share staged when the desktop progress dialog closes before background transfers finish", async () => {
  const { discard, emitTransfers } = await setup()
  document.querySelector<HTMLButtonElement>('[data-share-feature="machine"]')!.click()
  await vi.waitFor(() => expect(document.querySelector('[data-share-path]')?.textContent).toBe("/home/ada"))
  document.querySelector<HTMLButtonElement>("[data-share-send]")!.click()
  await vi.waitFor(() => expect(document.querySelector("[data-share-close]")).toBeTruthy())
  emitTransfers([transfer("transferring")])
  document.querySelector<HTMLButtonElement>("[data-share-close]")!.click()
  await vi.waitFor(() => expect(wrapper?.emitted("close")).toBeTruthy())
  expect(discard).not.toHaveBeenCalled()
  emitTransfers([transfer("completed")])
  await vi.waitFor(() => expect(discard).toHaveBeenCalledExactlyOnceWith("share-1"))
})

test("shares files to a session selected from the searchable session tree", async () => {
  const { wrapper: dialog, files } = await setup()
  const push = vi.spyOn(router, "push").mockResolvedValue(undefined)
  await vi.waitFor(() => expect(files.list).not.toHaveBeenCalled())
  document.querySelector<HTMLButtonElement>('[data-share-feature="session"]')!.click()
  await vi.waitFor(() => expect(document.querySelector('[data-share-session-id="30"]')).toBeTruthy())
  expect(document.body.textContent).toContain("Studio")
  document.querySelector<HTMLButtonElement>('[data-share-session-id="30"]')!.click()
  await dialog.findComponent(UiField).find("input").setValue("Please review")
  await flushPromises()
  document.querySelector<HTMLButtonElement>("[data-share-send]")!.click()
  await vi.waitFor(() => expect(pendingSessionShare.value).toMatchObject({ shareId: "share-1", teamId: "team-1", machineId: "m1", sessionId: "30", message: "Please review" }))
  expect(push).toHaveBeenCalledWith({ name: "session", params: { sessionId: "30" } })
  expect(files.enqueue).not.toHaveBeenCalled()
})

test("switching teams reloads machines and uses the new team's default folder", async () => {
  const { fake } = await setup({
    teams: [
      { id: "team-1", name: "Core Engineering", role: "owner" },
      { id: "team-2", name: "Research", role: "member" },
    ],
    machines: [machineFixture("m1", "team-1", "Studio"), machineFixture("m2", "team-2", "Lab")],
    listPath: target => target.kind === "machine" && target.machineId === "m2" ? "/srv/research" : "/home/ada",
  })
  document.querySelector<HTMLButtonElement>('[data-share-feature="machine"]')!.click()
  await vi.waitFor(() => expect(document.querySelector('[data-share-path]')?.textContent).toBe("/home/ada"))
  const trigger = document.querySelector<HTMLButtonElement>('button[aria-label="Change team"]')!
  trigger.click()
  await vi.waitFor(() => expect(document.querySelector('[data-share-team-id="team-2"]')).toBeTruthy())
  document.querySelector<HTMLButtonElement>('[data-share-team-id="team-2"]')!.click()
  await vi.waitFor(() => expect(document.querySelector('[data-share-path]')?.textContent).toBe("/srv/research"))
  expect(fake.central.machines).toHaveBeenLastCalledWith("team-2")
})

test("expands the shared file list with View all", async () => {
  await setup({
    share: {
      ...share,
      files: [
        ...share.files,
        { id: "file-2", name: "notes.txt", size: 8, mimeType: "text/plain", path: "/Documents/Shared/share-1/notes.txt" },
        { id: "file-3", name: "summary.pdf", size: 16, mimeType: "application/pdf", path: "/Documents/Shared/share-1/summary.pdf" },
      ],
    },
  })
  document.querySelector<HTMLButtonElement>('[data-share-feature="machine"]')!.click()
  await vi.waitFor(() => expect(document.querySelector("[data-share-view-all]")).toBeTruthy())
  expect(document.body.textContent).toContain("+1 more")
  expect(document.body.textContent).not.toContain("summary.pdf")
  document.querySelector<HTMLButtonElement>("[data-share-view-all]")!.click()
  await flushPromises()
  expect(document.body.textContent).toContain("summary.pdf")
  expect(document.body.textContent).toContain("Show less")
})

test("mobile sending keeps the dialog open until background transfers finish", async () => {
  const { emitTransfers } = await setup({ mobile: true })
  document.querySelector<HTMLButtonElement>('[data-share-feature="machine"]')!.click()
  await vi.waitFor(() => expect(document.querySelector('[data-share-path]')?.textContent).toBe("/home/ada"))
  document.querySelector<HTMLButtonElement>("[data-share-send]")!.click()
  await vi.waitFor(() => expect(document.querySelector("[data-share-progress]")).toBeTruthy())
  expect(document.querySelector("[data-share-close]")).toBeNull()
  emitTransfers([transfer("completed")])
  await vi.waitFor(() => expect(document.querySelector("[data-share-close]")).toBeTruthy())
})
