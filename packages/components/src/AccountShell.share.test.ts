import { flushPromises, mount, type VueWrapper } from "@vue/test-utils"
import { createContainer, provide, start } from "injeca"
import { createPinia, disposePinia, type Pinia } from "pinia"
import { afterEach, beforeEach, expect, test, vi } from "vitest"
import { configureClient, getClient } from "@deskfleet/client/platform"
import type { IncomingShare, IncomingShareApi } from "@deskfleet/client/incoming-share"
import AccountShell from "./AccountShell.vue"
import { i18n } from "./i18n/index.ts"
import { router } from "./router/index.ts"
import { incomingShareApiKey, pluginContainerInjectionKey } from "./sdk/index.ts"
import { fakeCentral, machineFixture } from "./test/central.ts"

const host = getClient()
let view: VueWrapper | undefined
let pinia: Pinia
beforeEach(() => { pinia = createPinia() })
afterEach(async () => {
  view?.unmount(); view = undefined
  disposePinia(pinia)
  configureClient(host)
  await router.replace("/")
  vi.restoreAllMocks()
})

const share: IncomingShare = {
  id: "share-1",
  files: [{ id: "file-1", name: "notes.txt", size: 5, mimeType: "text/plain", path: "/@shared/share-1/notes.txt" }],
}

test("AccountShell presents a pending system share via incomingShareApiKey once signed in and dismisses it on cancel", async () => {
  const fake = fakeCentral({ machines: [machineFixture("m1", "team-1", "Studio")] })
  const pending: IncomingShare[] = [share]
  const discard = vi.fn<(shareId: string) => Promise<void>>(async () => {})
  let notify: (() => void) | undefined
  const incomingShare: IncomingShareApi = {
    takePending: vi.fn(async () => pending.shift()),
    discard,
    onPending: listener => { notify = listener; return () => { notify = undefined } },
  }
  const container = createContainer()
  provide(container, incomingShareApiKey, () => incomingShare)
  await start(container)
  view = mount(AccountShell, {
    props: { host: { ...host, platform: "web", central: fake.central } },
    global: {
      plugins: [pinia, router, i18n],
      provide: {
        [pluginContainerInjectionKey as symbol]: container,
      },
    },
    attachTo: document.body,
  })
  await vi.waitFor(() => expect(document.body.textContent).toContain("Share to DeskFleet"))
  expect(incomingShare.takePending).toHaveBeenCalledTimes(1)
  const cancel = Array.from(document.querySelectorAll("button")).find(button => button.textContent?.trim() === "Cancel")
  expect(cancel).toBeTruthy()
  cancel!.click()
  await vi.waitFor(() => expect(discard).toHaveBeenCalledExactlyOnceWith("share-1"))
  await vi.waitFor(() => expect(document.body.textContent).not.toContain("Share to DeskFleet"))

  vi.mocked(incomingShare.takePending).mockClear()
  pending.push({ ...share, id: "share-2" })
  notify?.()
  await flushPromises()
  await vi.waitFor(() => expect(document.body.textContent).toContain("Share to DeskFleet"))
  expect(incomingShare.takePending).toHaveBeenCalled()
})
