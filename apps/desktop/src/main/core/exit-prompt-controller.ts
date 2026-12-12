import type { ApplicationExitDecision, ApplicationExitIntent, ApplicationExitPrompt } from "@deskfleet/client/application"
import type { CentralApi } from "@deskfleet/client/central"
import type { HostedDaemon } from "../local-agent-runtime.ts"

type HostedRegistrations = HostedDaemon["registrations"]

export interface ExitPromptDeps {
  registrations: () => HostedRegistrations
  central: () => Pick<CentralApi, "status" | "teams"> | undefined
  showWindow: () => Promise<void>
  continuePrompt: () => string
  publish: (prompt: ApplicationExitPrompt | null) => void
}

export class ExitPromptController {
  readonly #deps: ExitPromptDeps
  #pending: {
    prompt: ApplicationExitPrompt
    allowed: (r: { serverUrl: string; teamId: string; machineId: string }) => boolean
    resolve: (ok: boolean) => void
  } | null = null
  #responding = false

  constructor(deps: ExitPromptDeps) {
    this.#deps = deps
  }

  getPrompt(): ApplicationExitPrompt | null {
    return this.#pending ? structuredClone(this.#pending.prompt) : null
  }

  async confirmOrPrompt(intent: ApplicationExitIntent): Promise<boolean> {
    const registrations = this.#deps.registrations()
    const central = this.#deps.central()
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
        provider: s.provider,
        ...(s.providerName ? { providerName: s.providerName } : {}),
        ...(s.providerIcon ? { providerIcon: s.providerIcon } : {}),
        activity: s.activity,

        resumable: s.resumable,
      })),
    }
    this.abort()
    const { promise, resolve } = Promise.withResolvers<boolean>()
    this.#pending = {
      prompt,
      allowed: r => allowedKeys.has(`${r.serverUrl}\0${r.teamId}\0${r.machineId}`),
      resolve,
    }
    this.#deps.publish(this.getPrompt())
    void this.#deps.showWindow().catch(() => {
      if (this.#pending?.prompt === prompt) this.abort()
    })
    return promise

  }

  async respond(decision: ApplicationExitDecision): Promise<void> {
    const current = this.#pending
    if (!current || this.#responding) return
    if (decision.confirmed) {
      this.#responding = true
      try {
        await this.#deps.registrations()?.interruptRunningSessions(
          current.allowed,
          decision.autoContinue !== false ? this.#deps.continuePrompt() : undefined,
        )
      } finally {
        this.#responding = false
      }
    }
    if (this.#pending === current) {
      this.#pending = null
      this.#deps.publish(null)
      current.resolve(decision.confirmed)
    }
  }

  abort(): void {
    const current = this.#pending
    if (!current) return
    this.#pending = null
    this.#deps.publish(null)
    current.resolve(false)
  }
}
