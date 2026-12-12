import { DOMWrapper, flushPromises, mount, type VueWrapper } from "@vue/test-utils"
import { afterEach, expect, test, vi } from "vitest"
import type { ApplicationExitPrompt } from "@deskfleet/client/application"
import { i18n } from "../../i18n/index.ts"
import ExitRunningSessionsDialog from "./ExitRunningSessionsDialog.vue"

let view: VueWrapper | undefined
afterEach(async () => {
  view?.unmount()
  view = undefined
  await flushPromises()
})
const dialog = () => new DOMWrapper(document.querySelector<HTMLElement>('[role="dialog"]')!)

const prompt: ApplicationExitPrompt = {
  intent: "quit",
  sessions: [
    { teamId: "t-1", teamName: "Core", machineId: "m-1", sessionId: "s-1", workspaceName: "deskfleet", title: "Fix exit", provider: "codex", providerName: "Codex", activity: "working", resumable: true },
    { teamId: "t-2", machineId: "m-1", sessionId: "s-2", title: "", provider: "claude-code", activity: "permission", resumable: false },
  ],
}

test("navigates and cancels exit on row click, or submits auto-continue preference on confirm", async () => {
  const confirm = vi.fn(async () => {})
  const cancel = vi.fn(async () => {})
  const openSession = vi.fn()
  view = mount(ExitRunningSessionsDialog, {
    attachTo: document.body,
    props: { prompt, confirm, cancel, onOpenSession: openSession },
    global: { plugins: [i18n] },
  })
  await flushPromises()
  expect(dialog().text()).toContain("Core · deskfleet · Codex")
  expect(dialog().text()).toContain("Cannot auto-continue")
  await dialog().get('[data-exit-session="s-1"]').trigger("click")
  expect(openSession).toHaveBeenCalledWith({ teamId: "t-1", machineId: "m-1", sessionId: "s-1" })
  expect(cancel).toHaveBeenCalledOnce()

  view.unmount()
  view = mount(ExitRunningSessionsDialog, {
    attachTo: document.body,
    props: { prompt: { ...prompt, intent: "restart" }, confirm, cancel },
    global: { plugins: [i18n] },
  })
  await flushPromises()
  await dialog().get('[role="checkbox"]').trigger("click")
  await dialog().findAll("button").find(b => b.text().includes("Interrupt and restart"))!.trigger("click")
  await flushPromises()
  expect(confirm).toHaveBeenCalledWith(false)
})
