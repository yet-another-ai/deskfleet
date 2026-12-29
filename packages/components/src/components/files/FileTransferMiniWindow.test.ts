import { flushPromises, mount, type VueWrapper } from "@vue/test-utils"
import { afterEach, expect, test, vi } from "vitest"
import type { FileTransfer, TransferMiniApi } from "@deskfleet/client/files"
import { i18n } from "../../i18n/index.ts"
import FileTransferMiniWindow from "./FileTransferMiniWindow.vue"

const local = { kind: "local" } as const
const remote = { kind: "machine", machineId: "22", teamId: "3" } as const
const transferring: FileTransfer = {
  id: "transfer-1",
  name: "assets",
  kind: "directory",
  source: { target: local, path: "/Users/me/assets" },
  destination: { target: remote, path: "D:\\output\\assets" },
  state: "transferring",
  transferredBytes: 32,
  totalBytes: 64,
  bytesPerSecond: 16,
}
const completed: FileTransfer = {
  ...transferring,
  id: "transfer-2",
  name: "report.pdf",
  kind: "file",
  state: "completed",
  transferredBytes: 1_024,
  totalBytes: 1_024,
  bytesPerSecond: 0,
}

let wrapper: VueWrapper | undefined

function setup(transfers: FileTransfer[] = [transferring, completed], overrides: Partial<TransferMiniApi> = {}) {
  let update!: (value: FileTransfer[]) => void
  const unsubscribe = vi.fn()
  const api: TransferMiniApi = {
    transfers: vi.fn(async () => structuredClone(transfers)),
    cancel: vi.fn(async () => {}),
    retry: vi.fn(async () => {}),
    setCollapsed: vi.fn(async () => {}),
    close: vi.fn(async () => {}),
    onChanged: listener => { update = listener; return unsubscribe },
    ...overrides,
  }
  wrapper = mount(FileTransferMiniWindow, { props: { api }, global: { plugins: [i18n] } })
  return { view: wrapper, api, update, unsubscribe }
}

afterEach(() => {
  wrapper?.unmount()
  wrapper = undefined
})

test("lists active and finished transfers with an aggregate header count", async () => {
  const { view, api } = setup()
  await flushPromises()
  expect(api.transfers).toHaveBeenCalledOnce()
  expect(view.get('[data-testid="file-transfer-mini"]').attributes("data-collapsed")).toBe("false")
  expect(view.text()).toContain("1 active")
  expect(view.text()).toContain("assets")
  expect(view.text()).toContain("report.pdf")
  expect(view.text()).toContain("16 B/s")
  expect(view.text()).toContain("32 B / 64 B")
  const progress = view.get('[data-transfer-id="transfer-1"] progress')
  expect(progress.attributes("value")).toBe("50")
  expect(progress.attributes("aria-label")).toBe("assets")
})

test("preparing transfers expose an indeterminate bar until metadata arrives", async () => {
  const { view, update } = setup([{ ...transferring, state: "preparing", totalBytes: null, bytesPerSecond: 0 }])
  await flushPromises()
  expect(view.find('[data-transfer-id="transfer-1"] progress').exists()).toBe(false)
  expect(view.find('[data-transfer-id="transfer-1"] .transfer-progress-track').exists()).toBe(true)
  expect(view.find('[data-transfer-id="transfer-1"] .transfer-progress-waiting').exists()).toBe(true)
  update([transferring])
  await flushPromises()
  expect(view.get('[data-transfer-id="transfer-1"] progress').attributes("value")).toBe("50")
})

test("follows queue events and reports when every transfer finishes", async () => {
  const { view, update } = setup()
  await flushPromises()
  update([{ ...transferring, state: "completed", transferredBytes: 64 }])
  await flushPromises()
  expect(view.text()).toContain("All transfers finished")
  expect(view.text()).not.toContain("1 active")
})

test("collapses through the window API and closes the native window", async () => {
  const { view, api, update } = setup()
  await flushPromises()
  await view.get('[data-testid="file-transfer-mini-toggle"]').trigger("click")
  await flushPromises()
  expect(api.setCollapsed).toHaveBeenCalledWith(true)
  expect(view.get('[data-testid="file-transfer-mini"]').attributes("data-collapsed")).toBe("true")
  expect(view.find('[data-transfer-id="transfer-1"]').exists()).toBe(false)
  expect(view.get("progress").attributes("value")).toBe("50")
  update([{ ...transferring, state: "failed" }])
  await flushPromises()
  expect(view.find("progress").exists()).toBe(false)
  await view.get('[data-testid="file-transfer-mini-toggle"]').trigger("click")
  await flushPromises()
  expect(api.setCollapsed).toHaveBeenLastCalledWith(false)
  expect(view.get('[data-testid="file-transfer-mini"]').attributes("data-collapsed")).toBe("false")
  await view.get('[data-testid="file-transfer-mini-close"]').trigger("click")
  expect(api.close).toHaveBeenCalledOnce()
})

test("cancels, retries, and resolves conflicts without the main panel", async () => {
  const { view, api, update } = setup()
  await flushPromises()
  await view.get('[data-testid="file-transfer-mini-cancel"]').trigger("click")
  expect(api.cancel).toHaveBeenCalledWith(transferring.id)
  update([{ ...transferring, state: "failed", error: "Connection lost" }])
  await flushPromises()
  expect(view.text()).toContain("Connection lost")
  await view.get('[data-testid="file-transfer-mini-retry"]').trigger("click")
  expect(api.retry).toHaveBeenCalledWith(transferring.id, undefined)
  update([{ ...transferring, state: "conflict", error: "Already exists" }])
  await flushPromises()
  await view.findAll("button").find(button => button.text() === "Keep both")!.trigger("click")
  expect(api.retry).toHaveBeenLastCalledWith(transferring.id, "rename")
})

test("shows an empty state before the first transfer", async () => {
  const { view } = setup([])
  await flushPromises()
  expect(view.text()).toContain("No transfers")
  expect(view.text()).toContain("Send files from the File transfer panel.")
})

test("reports a rejected collapse without changing UI state", async () => {
  const { view } = setup([transferring], { setCollapsed: vi.fn(async () => { throw new Error("Window is gone") }) })
  await flushPromises()
  await view.get('[data-testid="file-transfer-mini-toggle"]').trigger("click")
  await flushPromises()
  expect(view.text()).toContain("Window is gone")
  expect(view.get('[data-testid="file-transfer-mini"]').attributes("data-collapsed")).toBe("false")
})

test("unsubscribes when the window document is unloaded", async () => {
  const { view, unsubscribe } = setup()
  await flushPromises()
  view.unmount()
  wrapper = undefined
  expect(unsubscribe).toHaveBeenCalledOnce()
})
