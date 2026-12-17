import { flushPromises, mount } from "@vue/test-utils"
import { afterEach, expect, test, vi } from "vitest"
import type { HostApi } from "@deskfleet/client/desktop-api"
import type { FilesApi, FileTransfer } from "@deskfleet/client/files"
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
import UiSelect from "../common/UiSelect.vue"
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

async function setup() {
  const fake = fakeCentral({ machines: [machineFixture("m1", "team-1", "Studio")] })
  fake.central.sessions = vi.fn(async () => [{ session: { ...agentSnapshot().session, id: "30", title: "Fix tests", updatedAt: "2026-12-17T09:00:00.000Z" }, turns: [], permissions: [], elicitations: [] }])
  session = createAccountSession(fake.central)
  await flushPromises()
  let notify: ((transfers: FileTransfer[]) => void) | undefined
  const files = {
    list: vi.fn<FilesApi["list"]>(async () => ({ path: "/home/ada", parentPath: null, homePath: "/home/ada", roots: [], entries: [] })),
    enqueue: vi.fn<FilesApi["enqueue"]>(async () => "task-1"),
    transfers: vi.fn<FilesApi["transfers"]>(async () => []),
    retry: vi.fn<FilesApi["retry"]>(async () => {}),
    onChanged: vi.fn<FilesApi["onChanged"]>(listener => { notify = listener; return () => {} }),
  } as unknown as FilesApi
  const discard = vi.fn(async () => {})
  const host = {
    ...getClient(), files, central: fake.central, locale: "en-US",
    incomingShare: { takePending: vi.fn(), readFile: vi.fn(), discard, onPending: vi.fn(() => () => {}) },
  } as HostApi
  wrapper = mount(ShareTargetDialog, {
    props: { share },
    attachTo: document.body,
    global: {
      plugins: [i18n],
      provide: {
        [accountSessionKey as symbol]: session,
        [platformClientKey as symbol]: host,
      },
    },
  })
  return { wrapper, files, fake, discard, emitTransfers: (list: FileTransfer[]) => notify?.(list) }
}

test("shares files to the default machine folder and discards after the queue completes", async () => {
  const { files, discard, emitTransfers } = await setup()
  await vi.waitFor(() => expect(files.list).not.toHaveBeenCalled())
  await document.querySelector<HTMLButtonElement>('[data-share-mode="machine"]')!.click()
  await vi.waitFor(() => expect(document.querySelector('[data-share-path]')?.textContent).toBe("/home/ada"))
  document.querySelector<HTMLButtonElement>('[data-share-send]')!.click()
  await vi.waitFor(() => expect(files.enqueue).toHaveBeenCalledOnce())
  expect(files.enqueue).toHaveBeenCalledWith({
    source: { target: { kind: "local" }, path: "/Documents/Shared/share-1/report.pdf" },
    destination: { target: { kind: "machine", machineId: "m1", teamId: "team-1" }, path: "/home/ada" },
    kind: "file",
  })
  emitTransfers([transfer("completed")])
  await vi.waitFor(() => expect(document.body.textContent).toContain("Files sent to the transfer queue."))
  expect(files.enqueue).toHaveBeenCalledOnce()
  expect(discard).toHaveBeenCalledExactlyOnceWith("share-1")
})

test("shares files to a selected session and hands them to the session surface", async () => {
  const { wrapper: dialog, files } = await setup()
  const push = vi.spyOn(router, "push").mockResolvedValue(undefined)
  await vi.waitFor(() => expect(files.list).not.toHaveBeenCalled())
  const sessionSelect = dialog.findAllComponents(UiSelect)[2]!
  await sessionSelect.vm.$emit("update:modelValue", "30")
  await dialog.findComponent(UiField).find("input").setValue("Please review")
  await flushPromises()
  document.querySelector<HTMLButtonElement>("[data-share-send]")!.click()
  await vi.waitFor(() => expect(pendingSessionShare.value).toMatchObject({ shareId: "share-1", teamId: "team-1", machineId: "m1", sessionId: "30", message: "Please review" }))
  expect(push).toHaveBeenCalledWith({ name: "session", params: { sessionId: "30" } })
  expect(files.enqueue).not.toHaveBeenCalled()
})
