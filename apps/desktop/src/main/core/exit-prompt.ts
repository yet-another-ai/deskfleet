import type { ApplicationExitIntent, ApplicationExitPrompt } from "@deskfleet/client/application"
import type { CentralApi } from "@deskfleet/client/central"
import type { LocalAgentRegistrations } from "./local-agent-controller.ts"
import type { ExitPromptDialogHandle, ExitPromptOutcome } from "./native-exit-prompt.ts"

export interface ExitPromptDeps {
  registrations: () => LocalAgentRegistrations | undefined
  central: () => Pick<CentralApi, "status" | "teams"> | undefined
  continuePrompt: () => string
  openDialog: (prompt: ApplicationExitPrompt) => ExitPromptDialogHandle
  fallbackDialog: (prompt: ApplicationExitPrompt) => Promise<ExitPromptOutcome>
  onOpenSession?: (target: { teamId: string; machineId: string; sessionId: string }) => void
}

export interface ExitPrompt {
  confirmOrPrompt(intent: ApplicationExitIntent): Promise<boolean>
  abort(): void
}

export function createExitPrompt(deps: ExitPromptDeps): ExitPrompt {
  let active: {
    intent: ApplicationExitIntent
    aborted: boolean
    handle: ExitPromptDialogHandle | null
    interrupting: boolean
  } | null = null

  const abort = (): void => {
    const current = active
    if (!current) return
    current.aborted = true
    active = null
    current.handle?.close()
  }

  return {
    async confirmOrPrompt(intent) {
      if (active) {
        if (active.interrupting) return false
        if (active.intent === intent) { active.handle?.focus(); return false }
        abort()
      }

      const current = { intent, aborted: false, handle: null as ExitPromptDialogHandle | null, interrupting: false }
      active = current

      try {
        const registrations = deps.registrations()
        const central = deps.central()
        if (!registrations || !central) return true
        const raw = await registrations.runningSessions()
        if (current.aborted || active !== current) return false
        if (!raw.length) return true
        const account = await central.status()
        if (current.aborted || active !== current) return false
        if (!account.user) return true

        const teams = await central.teams().then(list => new Map(list.map(t => [t.id, t.name])), () => undefined)
        if (current.aborted || active !== current) return false
        const matched = raw.filter(s => s.serverUrl === account.serverUrl
          && (teams ? teams.has(s.teamId) : s.participantUserIds.includes(account.user!.id)))
        if (!matched.length) return true

        const allowedKeys = new Set(matched.map(s => `${s.serverUrl}\0${s.teamId}\0${s.machineId}`))
        const multiTeam = (teams?.size ?? 0) > 1
        const prompt: ApplicationExitPrompt = {
          intent,
          sessions: matched.map(s => ({
            teamId: s.teamId,
            ...(multiTeam && teams?.get(s.teamId) ? { teamName: teams.get(s.teamId) } : {}),
            machineId: s.machineId,
            sessionId: s.sessionId,
            ...(s.workspaceName ? { workspaceName: s.workspaceName } : {}),
            title: s.title,
            activity: s.activity,
            resumable: s.resumable,
          })),
        }

        let outcome: ExitPromptOutcome
        try {
          current.handle = deps.openDialog(prompt)
          outcome = await current.handle.result
        } catch (error) {
          if (current.aborted || active !== current) return false
          console.error("Native exit prompt failed, falling back to system dialog", error)
          current.handle = null
          outcome = await deps.fallbackDialog(prompt)
        }

        if (current.aborted || active !== current) return false
        if (outcome.kind === "openSession") {
          deps.onOpenSession?.({ teamId: outcome.teamId, machineId: outcome.machineId, sessionId: outcome.sessionId })
          return false
        }
        if (outcome.kind !== "confirm") return false

        current.interrupting = true
        await deps.registrations()?.interruptRunningSessions(
          r => allowedKeys.has(`${r.serverUrl}\0${r.teamId}\0${r.machineId}`),
          outcome.autoContinue ? deps.continuePrompt() : undefined,
        )
        return !current.aborted
      } finally {
        if (active === current) active = null
      }
    },
    abort,
  }
}
