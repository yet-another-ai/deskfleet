import { spawn } from "node:child_process"
import { EventEmitter } from "node:events"
import { PassThrough } from "node:stream"
import { afterEach, expect, test, vi } from "vitest"
import type { ApplicationExitPrompt } from "@deskfleet/client/application"

const { showMessageBox } = vi.hoisted(() => ({ showMessageBox: vi.fn() }))
vi.mock("electron", () => ({ dialog: { showMessageBox } }))
vi.mock("node:child_process", () => ({ spawn: vi.fn() }))

import { setMainLocale } from "./i18n.ts"
import { formatExitPromptDescription, showFallbackExitMessageBox, spawnNativeExitPrompt } from "./native-exit-prompt.ts"

const children: EventEmitter[] = []
afterEach(() => {
  for (const child of children.splice(0)) child.emit("close", 0, null)
  setMainLocale("en-US")
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

const samplePrompt: ApplicationExitPrompt = {
  intent: "quit",
  sessions: [{
    teamId: "team-a",
    teamName: "Alpha",
    machineId: "m-1",
    sessionId: "s-1",
    workspaceName: "DeskFleet",
    title: "Build task",
    activity: "working",
    resumable: true,
  }],
}

function fixture(platform: NodeJS.Platform = "darwin", timeoutMs = 5_000) {
  const env = { ...process.env, GPUI_VIEW_RETENTION: "1" }
  vi.stubGlobal("process", { ...process, platform, env })
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill: vi.fn(),
  })
  children.push(child)
  vi.mocked(spawn).mockReturnValue(child as unknown as ReturnType<typeof spawn>)
  const handle = spawnNativeExitPrompt("/bundled/deskfleet-native-ui", samplePrompt, "dark", timeoutMs)
  const options = vi.mocked(spawn).mock.calls[0]![2]!
  return { child, env, handle, options }
}

test("spawns deskfleet-native-ui exit-prompt with localized view payload, focuses, and resolves confirm", async () => {
  setMainLocale("zh-cmn-Hans-CN")
  const { child, handle, options, env } = fixture("win32")
  expect(spawn).toHaveBeenCalledExactlyOnceWith("/bundled/deskfleet-native-ui", ["exit-prompt"], expect.any(Object))
  expect(options.env).toEqual({ ...env, GPUI_VIEW_RETENTION: "0" })

  const initial = JSON.parse(child.stdin.read().toString()) as { type: string; prompt: Record<string, unknown> }
  expect(initial.type).toBe("show")
  expect(initial.prompt).toMatchObject({
    title: "退出 DeskFleet？",
    confirmLabel: "仍然退出",
    cancelLabel: "取消",
    autoContinueLabel: "下次启动时自动继续",
    theme: "dark",
  })

  child.stdout.write('{"type":"ready"}\n')
  handle.focus()
  expect(JSON.parse(child.stdin.read().toString())).toEqual({ type: "focus" })

  child.stdout.write('{"type":"confirm","autoContinue":true}\n')
  await expect(handle.result).resolves.toEqual({ kind: "confirm", autoContinue: true })
})

test("rejects when native exit prompt exits before ready or times out", async () => {
  const crashed = fixture("darwin")
  crashed.child.stderr.write("no display server")
  crashed.child.emit("close", 1, null)
  await expect(crashed.handle.result).rejects.toThrow("no display server")

  vi.clearAllMocks()
  const timedOut = fixture("darwin", 30)
  await expect(timedOut.handle.result).rejects.toThrow("did not become ready")
})

test("fallback message box formats singular/plural descriptions and returns checkbox state", async () => {
  setMainLocale("en-US")
  expect(formatExitPromptDescription(1)).toBe("1 running session will be interrupted.")
  expect(formatExitPromptDescription(3)).toBe("3 running sessions will be interrupted.")

  showMessageBox.mockResolvedValueOnce({ response: 0, checkboxChecked: true })
  const outcome = await showFallbackExitMessageBox(samplePrompt)
  expect(outcome).toEqual({ kind: "confirm", autoContinue: true })
  expect(showMessageBox).toHaveBeenCalledWith(expect.objectContaining({
    type: "warning",
    message: "Quit DeskFleet?",
    checkboxLabel: "Auto-continue on next launch",
    checkboxChecked: true,
    defaultId: 1,
    cancelId: 1,
  }))
})
