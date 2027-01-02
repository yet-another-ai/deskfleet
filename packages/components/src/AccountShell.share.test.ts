import { flushPromises, mount, type VueWrapper } from "@vue/test-utils"
import { createContainer, provide, start } from "injeca"
import { createPinia, disposePinia, type Pinia } from "pinia"
import { afterEach, beforeEach, expect, test, vi } from "vitest"
import type { IncomingShare, IncomingShareApi } from "@deskfleet/client/incoming-share"
import { configureClient, getClient } from "@deskfleet/client/platform"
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

async function setup(takePending: IncomingShareApi["takePending"]) {
  const fake = fakeCentral({ machines: [machineFixture("m1", "team-1", "Studio")] })
  const discard = vi.fn(async () => {})
  let notify: (() => void) | undefined
  const incomingShare: IncomingShareApi = {
    takePending,
    discard,
    onPending: listener => { notify = listener; return () => { notify = undefined } },
  }
  const container = createContainer()
  provide(container, incomingShareApiKey, () => incomingShare)
  await start(container)
  view = mount(AccountShell, {
    props: { host: { ...host, platform: "web", central: fake.central } },
    global: { plugins: [pinia, router, i18n], provide: { [pluginContainerInjectionKey as symbol]: container } },
    attachTo: document.body,
  })
  return { fake, discard, notify: () => notify?.() }
}

test("AccountShell presents pending shares via incomingShareApiKey and discards on cancel", async () => {
  const pending: IncomingShare[] = [share]
  const { discard, notify } = await setup(async () => pending.shift())
  await vi.waitFor(() => expect(document.body.textContent).toContain("Share to DeskFleet"))
  Array.from(document.querySelectorAll("button")).find(b => b.textContent?.trim() === "Cancel")!.click()
  await vi.waitFor(() => expect(discard).toHaveBeenCalledExactlyOnceWith("share-1"))
  await vi.waitFor(() => expect(document.body.textContent).not.toContain("Share to DeskFleet"))

  pending.push({ ...share, id: "share-2" })
  notify()
  await flushPromises()
  await vi.waitFor(() => expect(document.body.textContent).toContain("Share to DeskFleet"))
})

test("a share taken across sign-out is discarded before the next account opens its picker", async () => {
  const first = Promise.withResolvers<IncomingShare>()
  const takePending = vi.fn<IncomingShareApi["takePending"]>()
    .mockReturnValueOnce(first.promise)
    .mockResolvedValueOnce({ ...share, id: "share-2", files: [{ ...share.files[0]!, name: "next.txt" }] })
  const { fake, discard } = await setup(takePending)
  await vi.waitFor(() => expect(takePending).toHaveBeenCalledOnce())
  fake.state.signedIn = false
  fake.emit({ type: "accountChanged" })
  await flushPromises()
  fake.state.signedIn = true
  fake.emit({ type: "accountChanged" })
  await flushPromises()
  first.resolve(share)
  await vi.waitFor(() => expect(discard).toHaveBeenCalledExactlyOnceWith(share.id))
  await vi.waitFor(() => expect(document.body.textContent).toContain("next.txt"))
  expect(document.body.textContent).not.toContain("notes.txt")
})
