import type { ApplicationExitIntent, ApplicationExitPrompt, ExitRunningSession } from "@deskfleet/client/application"
import { dialog } from "electron"
import { spawn } from "node:child_process"
import { createInterface } from "node:readline"
import { t } from "./i18n.ts"

export type ExitPromptTheme = "light" | "dark"

export type ExitPromptOutcome =
  | { kind: "confirm"; autoContinue: boolean }
  | { kind: "cancel" }
  | { kind: "openSession"; teamId: string; machineId: string; sessionId: string }

export interface ExitPromptDialogHandle {
  readonly result: Promise<ExitPromptOutcome>
  focus(): void
  close(): void
}

const STARTUP_TIMEOUT_MS = 5_000
const MAX_FALLBACK_SESSIONS = 8

const TITLE_KEYS: Record<ApplicationExitIntent, string> = {
  quit: "exitPrompt.quitTitle",
  quitAndUpdate: "exitPrompt.quitAndUpdateTitle",
  restart: "exitPrompt.restartTitle",
}
const CONFIRM_KEYS: Record<ApplicationExitIntent, string> = {
  quit: "exitPrompt.quitConfirm",
  quitAndUpdate: "exitPrompt.quitAndUpdateConfirm",
  restart: "exitPrompt.restartConfirm",
}
const ACTIVITY_KEYS: Record<ExitRunningSession["activity"], string> = {
  working: "agent.working",
  permission: "agent.permissionRequired",
  question: "agent.questions.title",
}

export function formatExitPromptDescription(count: number): string {
  const parts = t("exitPrompt.description", { count }).split(" | ")
  return count === 1 ? parts[0]! : (parts[1] ?? parts[0]!)
}

export function buildExitPromptView(prompt: ApplicationExitPrompt, theme: ExitPromptTheme) {
  const hasResumable = prompt.sessions.some(session => session.resumable)
  return {
    title: t(TITLE_KEYS[prompt.intent]),
    description: formatExitPromptDescription(prompt.sessions.length),
    confirmLabel: t(CONFIRM_KEYS[prompt.intent]),
    cancelLabel: t("catalog.cancel"),
    ...(hasResumable ? { autoContinueLabel: t("exitPrompt.autoContinue") } : {}),
    theme,
    sessions: prompt.sessions.map(session => {
      const subtitle = [
        session.teamName,
        session.workspaceName,
        session.resumable ? undefined : t("exitPrompt.notResumable"),
      ].filter(Boolean).join(" · ")
      return {
        teamId: session.teamId,
        machineId: session.machineId,
        sessionId: session.sessionId,
        title: session.title || t("session.label", { id: session.sessionId }),
        ...(subtitle ? { subtitle } : {}),
        activity: session.activity,
        activityLabel: t(ACTIVITY_KEYS[session.activity]),
      }
    }),
  }
}

export function spawnNativeExitPrompt(
  executable: string,
  prompt: ApplicationExitPrompt,
  theme: ExitPromptTheme,
  startupTimeoutMs = STARTUP_TIMEOUT_MS,
): ExitPromptDialogHandle {
  const child = spawn(executable, ["exit-prompt"], {
    stdio: ["pipe", "pipe", "pipe"],
    env: process.platform === "win32" ? { ...process.env, GPUI_VIEW_RETENTION: "0" } : process.env,
  })
  const lines = createInterface({ input: child.stdout })
  const { promise, resolve, reject } = Promise.withResolvers<ExitPromptOutcome>()
  let settled = false, closedByHost = false, ready = false, exited = false
  let diagnostics = ""
  let killTimer: ReturnType<typeof setTimeout> | undefined

  const write = (payload: unknown): void => {
    if (!settled && !closedByHost && !exited && child.stdin.writable) child.stdin.write(`${JSON.stringify(payload)}\n`)
  }
  const terminate = (): void => {
    if (exited) return
    try { if (child.stdin.writable) child.stdin.end(`${JSON.stringify({ type: "close" })}\n`) } catch { /* ignore */ }
    if (!killTimer) {
      killTimer = setTimeout(() => { if (!exited) { try { child.kill("SIGKILL") } catch { /* ignore */ } } }, 2_000)
      killTimer.unref()
    }
  }
  const finish = (outcome: ExitPromptOutcome): void => {
    if (settled) return
    settled = true
    clearTimeout(startupTimer)
    lines.close()
    resolve(outcome)
  }
  const fail = (error: unknown): void => {
    if (settled) return
    settled = true
    clearTimeout(startupTimer)
    lines.close()
    terminate()
    reject(error instanceof Error ? error : new Error(String(error)))
  }

  const startupTimer = setTimeout(() => {
    if (!ready) fail(new Error(`Native exit prompt did not become ready within ${startupTimeoutMs}ms${diagnostics.trim() ? `: ${diagnostics.trim()}` : ""}`))
  }, startupTimeoutMs)
  startupTimer.unref()

  child.stderr.setEncoding("utf8").on("data", (chunk: string) => { diagnostics = (diagnostics + chunk).slice(-8192) })
  child.on("error", fail)
  child.stdin.on("error", error => { if (!closedByHost) fail(error) })
  child.once("close", (code, signal) => {
    exited = true
    clearTimeout(startupTimer)
    if (killTimer) { clearTimeout(killTimer); killTimer = undefined }
    lines.close()
    if (settled) return
    if (closedByHost || (ready && code === 0 && !signal)) finish({ kind: "cancel" })
    else fail(new Error(`Native exit prompt exited (${signal ?? code ?? "unknown"})${diagnostics.trim() ? `: ${diagnostics.trim()}` : ""}`))
  })

  lines.on("line", line => {
    if (settled || closedByHost || !line.trim()) return
    try {
      const value = JSON.parse(line) as Record<string, unknown>
      if (value.type === "ready") { ready = true; clearTimeout(startupTimer) }
      else if (value.type === "confirm") finish({ kind: "confirm", autoContinue: value.autoContinue === true })
      else if (value.type === "cancel") finish({ kind: "cancel" })
      else if (value.type === "openSession" && typeof value.teamId === "string" && typeof value.machineId === "string" && typeof value.sessionId === "string") {
        finish({ kind: "openSession", teamId: value.teamId, machineId: value.machineId, sessionId: value.sessionId })
      } else if (value.type === "error") fail(new Error(typeof value.error === "string" ? value.error : "Native exit prompt UI error"))
    } catch (error) { fail(error) }
  })

  try { write({ type: "show", prompt: buildExitPromptView(prompt, theme) }) } catch (error) { fail(error) }

  return {
    result: promise,
    focus() { try { write({ type: "focus" }) } catch { /* ignore */ } },
    close() {
      if (closedByHost) return
      closedByHost = true
      terminate()
      finish({ kind: "cancel" })
    },
  }
}

export async function showFallbackExitMessageBox(prompt: ApplicationExitPrompt): Promise<ExitPromptOutcome> {
  const view = buildExitPromptView(prompt, "light")
  const lines = view.sessions.slice(0, MAX_FALLBACK_SESSIONS).map(s => s.subtitle ? `• ${s.title} (${s.subtitle})` : `• ${s.title}`)
  if (view.sessions.length > MAX_FALLBACK_SESSIONS) lines.push(`• … +${view.sessions.length - MAX_FALLBACK_SESSIONS}`)
  const choice = await dialog.showMessageBox({
    type: "warning",
    message: view.title,
    detail: [view.description, "", ...lines].join("\n"),
    buttons: [view.confirmLabel, view.cancelLabel],
    defaultId: 1,
    cancelId: 1,
    ...(view.autoContinueLabel ? { checkboxLabel: view.autoContinueLabel, checkboxChecked: true } : {}),
  })
  return choice.response === 0
    ? { kind: "confirm", autoContinue: Boolean(view.autoContinueLabel) && choice.checkboxChecked }
    : { kind: "cancel" }
}
