import { expect, test, vi } from "vitest"
import type { ApplicationExitPrompt } from "@deskfleet/client/application"
import type { HostedRunningSession } from "@deskfleet/daemon"
import { UpdateController, type UpdateDriver } from "../update-controller.ts"
import { ExitPromptController } from "./exit-prompt-controller.ts"

const session = (overrides: Partial<HostedRunningSession> = {}): HostedRunningSession => ({
  serverUrl: "https://deskfleet.test",
  teamId: "team-a",
  machineId: "m-1",
  sessionId: "s-1",
  workspaceName: "DeskFleet",
  title: "Active task",
  provider: "codex",
  providerName: "Codex",
  providerIcon: "openai",
  activity: "working",
  resumable: true,
  participantUserIds: ["u-1"],
  ...overrides,
})

test("skips window wakeup without accessible running sessions and filters by team on prompt", async () => {
  const showWindow = vi.fn(async () => {})
  const published: Array<ApplicationExitPrompt | null> = []
  const interrupted: Array<{ allowed: boolean[]; prompt?: string }> = []
  let running = [session({ teamId: "other-team", participantUserIds: ["u-2"] })]
  const controller = new ExitPromptController({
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
    showWindow,
    continuePrompt: () => "系统继续提示词",
    publish: prompt => published.push(prompt),
  })

  await expect(controller.confirmOrPrompt("quit")).resolves.toBe(true)
  expect(showWindow).not.toHaveBeenCalled()
  expect(published).toEqual([])

  running = [session({ teamId: "team-a", sessionId: "s-1" }), session({ teamId: "other-team", sessionId: "s-2" })]
  const cancelled = controller.confirmOrPrompt("quitAndUpdate")
  await vi.waitFor(() => expect(showWindow).toHaveBeenCalledOnce())
  expect(controller.getPrompt()?.sessions.map(s => [s.teamName, s.sessionId, s.provider, s.providerIcon])).toEqual([["Alpha", "s-1", "codex", "openai"]])
  await controller.respond({ confirmed: false })
  await expect(cancelled).resolves.toBe(false)
  expect(interrupted).toHaveLength(0)

  const confirmed = controller.confirmOrPrompt("restart")
  await vi.waitFor(() => expect(showWindow).toHaveBeenCalledTimes(2))
  await controller.respond({ confirmed: true, autoContinue: true })
  await expect(confirmed).resolves.toBe(true)
  expect(interrupted).toEqual([{ allowed: [true, false, false], prompt: "系统继续提示词" }])
  expect(published.at(-1)).toBeNull()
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
