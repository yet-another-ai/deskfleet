import type { ApplicationExitDecision, ApplicationExitIntent, ApplicationExitPrompt } from "@deskfleet/client/application"
import type { CentralApi } from "@deskfleet/client/central"
import type { LocalAgentRegistrations } from "../local-agent-controller.ts"

export interface ExitPromptDeps {
  registrations: () => LocalAgentRegistrations | undefined
  central: () => Pick<CentralApi, "status" | "teams"> | undefined
  showWindow: () => Promise<void>
  continuePrompt: () => string
  publish: (prompt: ApplicationExitPrompt | null) => void
}

export interface ExitPrompt {
  getPrompt(): ApplicationExitPrompt | null
  confirmOrPrompt(intent: ApplicationExitIntent): Promise<boolean>
  respond(decision: ApplicationExitDecision): Promise<void>
  abort(): void
}

export function createExitPrompt(deps: ExitPromptDeps): ExitPrompt {
  let pending: {
    prompt: ApplicationExitPrompt
    allowed: (r: { serverUrl: string; teamId: string; machineId: string }) => boolean
    resolve: (ok: boolean) => void
  } | null = null
  let responding = false

  const getPrompt = (): ApplicationExitPrompt | null => (pending ? structuredClone(pending.prompt) : null)

  const abort = (): void => {
    const current = pending
    if (!current) return
    pending = null
    deps.publish(null)
    current.resolve(false)
  }

  return {
    getPrompt,
    async confirmOrPrompt(intent) {
      const registrations = deps.registrations()
      const central = deps.central()
      if (!registrations || !central) return true
      const raw = await registrations.runningSessions()
      if (!raw.length) return true
      const account = await central.status()
      if (!account.user) return true

      const teams = await central.teams().then(list => new Map(list.map(t => [t.id, t.name])), () => undefined)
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
      abort()
      const { promise, resolve } = Promise.withResolvers<boolean>()
      pending = {
        prompt,
        allowed: r => allowedKeys.has(`${r.serverUrl}\0${r.teamId}\0${r.machineId}`),
        resolve,
      }
      deps.publish(getPrompt())
      void deps.showWindow().catch(() => {
        if (pending?.prompt === prompt) abort()
      })
      return promise
    },
    async respond(decision) {
      const current = pending
      if (!current || responding) return
      if (decision.confirmed) {
        responding = true
        try {
          await deps.registrations()?.interruptRunningSessions(
            current.allowed,
            decision.autoContinue !== false ? deps.continuePrompt() : undefined,
          )
        } finally {
          responding = false
        }
      }
      if (pending === current) {
        pending = null
        deps.publish(null)
        current.resolve(decision.confirmed)
      }
    },
    abort,
  }
}
