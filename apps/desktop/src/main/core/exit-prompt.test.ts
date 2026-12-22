import type { ApplicationExitPrompt } from "@deskfleet/client/application"
import type { HostedRunningSession } from "@deskfleet/daemon"
import { expect, test, vi } from "vitest"
import { createExitPrompt } from "./exit-prompt.ts"
import type { ExitPromptDialogHandle, ExitPromptOutcome } from "./native-exit-prompt.ts"
import { UpdateController, type UpdateDriver } from "./update-controller.ts"

const session = (overrides: Partial<HostedRunningSession> = {}): HostedRunningSession => ({
  serverUrl: "https://deskfleet.test",
  teamId: "team-a",
  machineId: "m-1",
  sessionId: "s-1",
  workspaceName: "DeskFleet",
  title: "Active task",
  activity: "working",
  resumable: true,
  participantUserIds: ["u-1"],
  ...overrides,
})

function deferredDialog() {
  const { promise, resolve, reject } = Promise.withResolvers<ExitPromptOutcome>()
  const handle: ExitPromptDialogHandle = {
    result: promise,
    focus: vi.fn(),
    close: vi.fn(() => resolve({ kind: "cancel" })),
  }
  return { handle, resolve, reject }
}

test("skips dialog without accessible running sessions and handles cancel, openSession, focus, and confirm", async () => {
  const prompts: ApplicationExitPrompt[] = []
  const openedSessions: Array<{ teamId: string; machineId: string; sessionId: string }> = []
  const interrupted: Array<{ allowed: boolean[]; prompt?: string }> = []
  const dialogs: Array<ReturnType<typeof deferredDialog>> = []
  const fallbackDialog = vi.fn(async () => ({ kind: "cancel" as const }))
  let running = [session({ teamId: "other-team", participantUserIds: ["u-2"] })]

  const exitPrompt = createExitPrompt({
    registrations: () => ({
      runningSessions: async () => running,
      interruptRunningSessions: async (filter, prompt) => {
        interrupted.push({
          allowed: ["team-a", "team-b", "other-team"].map(teamId =>
            filter({ serverUrl: "https://deskfleet.test", teamId, machineId: "m-1" })),
          prompt,
        })
      },
    }),
    central: () => ({
      status: async () => ({ serverUrl: "https://deskfleet.test", siteAdmin: false, user: { id: "u-1", email: "a@b.test", name: "Ada" } }),
      teams: async () => [{ id: "team-a", name: "Alpha", role: "owner" }, { id: "team-b", name: "Beta", role: "member" }],
    }),
    continuePrompt: () => "系统继续提示词",
    openDialog: prompt => {
      prompts.push(prompt)
      const next = deferredDialog()
      dialogs.push(next)
      return next.handle
    },
    fallbackDialog,
    onOpenSession: target => openedSessions.push(target),
  })

  await expect(exitPrompt.confirmOrPrompt("quit")).resolves.toBe(true)
  expect(prompts).toHaveLength(0)

  running = [session({ teamId: "team-a", sessionId: "s-1" }), session({ teamId: "other-team", sessionId: "s-2" })]
  const cancelled = exitPrompt.confirmOrPrompt("quitAndUpdate")
  await vi.waitFor(() => expect(dialogs).toHaveLength(1))
  expect(prompts[0]?.sessions.map(s => [s.teamName, s.sessionId])).toEqual([["Alpha", "s-1"]])

  await expect(exitPrompt.confirmOrPrompt("quitAndUpdate")).resolves.toBe(false)
  expect(dialogs[0]!.handle.focus).toHaveBeenCalledOnce()
  expect(dialogs).toHaveLength(1)

  dialogs[0]!.resolve({ kind: "cancel" })
  await expect(cancelled).resolves.toBe(false)
  expect(interrupted).toHaveLength(0)

  const jump = exitPrompt.confirmOrPrompt("quit")
  await vi.waitFor(() => expect(dialogs).toHaveLength(2))
  dialogs[1]!.resolve({ kind: "openSession", teamId: "team-a", machineId: "m-1", sessionId: "s-1" })
  await expect(jump).resolves.toBe(false)
  expect(openedSessions).toEqual([{ teamId: "team-a", machineId: "m-1", sessionId: "s-1" }])
  expect(interrupted).toHaveLength(0)

  const confirmed = exitPrompt.confirmOrPrompt("restart")
  await vi.waitFor(() => expect(dialogs).toHaveLength(3))
  dialogs[2]!.resolve({ kind: "confirm", autoContinue: true })
  await expect(confirmed).resolves.toBe(true)
  expect(interrupted).toEqual([{ allowed: [true, false, false], prompt: "系统继续提示词" }])
  expect(fallbackDialog).not.toHaveBeenCalled()
})

test("falls back to the system message box when the native UI process fails, but not when aborted", async () => {
  const interrupted: Array<string | undefined> = []
  const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {})
  try {
    const dialogs: Array<ReturnType<typeof deferredDialog>> = []
    const fallbackDialog = vi.fn(async () => ({ kind: "confirm" as const, autoContinue: false }))
    const exitPrompt = createExitPrompt({
      registrations: () => ({
        runningSessions: async () => [session()],
        interruptRunningSessions: async (_filter, prompt) => { interrupted.push(prompt) },
      }),
      central: () => ({
        status: async () => ({ serverUrl: "https://deskfleet.test", siteAdmin: false, user: { id: "u-1", email: "a@b.test", name: "Ada" } }),
        teams: async () => [{ id: "team-a", name: "Alpha", role: "owner" }],
      }),
      continuePrompt: () => "continue",
      openDialog: () => {
        const next = deferredDialog()
        dialogs.push(next)
        return next.handle
      },
      fallbackDialog,
    })

    const fallingBack = exitPrompt.confirmOrPrompt("quit")
    await vi.waitFor(() => expect(dialogs).toHaveLength(1))
    dialogs[0]!.reject(new Error("GPU unavailable"))
    await expect(fallingBack).resolves.toBe(true)
    expect(fallbackDialog).toHaveBeenCalledOnce()
    expect(interrupted).toEqual([undefined])

    const aborted = exitPrompt.confirmOrPrompt("quit")
    await vi.waitFor(() => expect(dialogs).toHaveLength(2))
    exitPrompt.abort()
    await expect(aborted).resolves.toBe(false)
    expect(dialogs[1]!.handle.close).toHaveBeenCalledOnce()
    expect(fallbackDialog).toHaveBeenCalledOnce()
  } finally {
    errorSpy.mockRestore()
  }
})

test("update install stays in downloaded state when exit confirmation is declined", async () => {
  const driver: UpdateDriver = { check: async () => "1.2.0", download: async p => p(100), install: vi.fn(), close: vi.fn() }
  const beforeInstall = vi.fn(async () => {})
  const updates = new UpdateController(driver, () => {}, beforeInstall, "1.1.0", false)
  let ok = false
  updates.setConfirmInstall(async () => ok)
  await updates.check()
  await updates.install()
  expect(updates.get().status).toBe("downloaded")
  expect(driver.install).not.toHaveBeenCalled()
  ok = true
  await updates.install()
  expect(driver.install).toHaveBeenCalledOnce()
})
