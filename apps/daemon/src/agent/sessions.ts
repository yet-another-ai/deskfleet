import { createHash, randomUUID } from "node:crypto"
import type { AgentActor, AgentCommand, AgentEvent, AgentMethod, AgentPreview, AgentSnapshot } from "@deskfleet/protocol/agent"
import { isSnapshotReference, returnsSessionUpdate } from "@deskfleet/protocol/agent-command-results"
import { validateAgentConfigurationSelection, type AgentConfigurationSelection } from "@deskfleet/protocol/agent-configuration"
import { auditedElicitationResponse } from "@deskfleet/protocol/agent-elicitation"
import type { AgentLiveUpdate } from "@deskfleet/protocol/agent-live"
import { validateProviderId } from "@deskfleet/protocol/provider"
import { emptySessionDefaultsSnapshot, parseCoordinatorOptionsParams } from "@deskfleet/protocol/session-defaults"
import type { SuperCoordinatorOptions } from "@deskfleet/protocol/super-agent"
import type { WorktreePreferences } from "@deskfleet/protocol/worktree-preferences"
import type { AgentProvider } from "../acp/connection.ts"
import { defaultAgentProvider as codexProvider } from "../acp/registry.ts"
import { GitInspection } from "../git/inspection.ts"
import { readCommitDetail, readCommitFileDiff, readGitLog } from "../git/log.ts"
import { GitOperations, parseExpectedCheckout } from "../git/operations.ts"
import { prepareGitWorkspace } from "../git/preparation.ts"
import type { DaemonCatalog } from "../machine/catalog.ts"
import type { AgentProviders } from "../providers/providers.ts"
import type { TerminalSessions } from "../terminals/terminals.ts"
import { ComposerReferences } from "./composer-references.ts"
import { SessionConversation } from "./conversation.ts"
import { AgentDiscovery } from "./discovery.ts"
import { verifySessionHistory } from "./history-proof.ts"
import type { AgentMcp } from "./mcp.ts"
import { canonicalJson, recordId, requestParams, requiredString } from "./params.ts"
import { SessionPresence, type SessionPresenceUpdate } from "./presence.ts"
import { SessionProvisioning } from "./provisioning.ts"
import { SessionAdmissions, unavailableAgentQuotas, type AgentQuotaAuthority } from "./quotas.ts"
import { recoverInterruptedSessions } from "./recovery.ts"
import { AgentRuntime, type ResolveAgentProvider } from "./runtime.ts"
import {
  evaluateSessionDefaultsSnapshot,
  resolveCreationDefaults,
  updateSessionDefaults,
  type SessionDefaultsCapabilityDeps,
  type SessionDefaultsProviderInfo,
  type SessionDefaultsStore,
} from "./session-defaults.ts"
import { markSessionRead, markSessionUnread, rememberSessionViewer, renameSession } from "./session-metadata.ts"
import { SessionTransitions } from "./session-transitions.ts"
import { AgentJournal, errorMessage, liveTurn, requireActiveSession, sessionIdPages, timestamp, type AgentPersistence } from "./store.ts"

export type RunningSessionActivity = "working" | "permission" | "question"

export interface RunningAgentSession {
  sessionId: string
  workspaceId?: string
  title: string
  activity: RunningSessionActivity
  resumable: boolean
  participantUserIds: string[]
}

function snapshotRunningActivity(snapshot: AgentSnapshot, provisioning: boolean): RunningSessionActivity | undefined {
  if (snapshot.session.archiveState !== "active") return undefined
  if (snapshot.session.lifecycle !== "ready" && snapshot.session.lifecycle !== "provisioning") return undefined
  if (snapshot.permissions.some(permission => permission.state === "pending")) return "permission"
  if (snapshot.elicitations.some(elicitation => elicitation.state === "pending")) return "question"
  if (snapshot.turns.some(liveTurn)) return "working"
  if (snapshot.session.lifecycle === "provisioning" && provisioning) return "working"
  if (snapshot.runs.some(run => run.state === "starting" || run.state === "running")
    && snapshot.inputs.some(input => (input.state === "pending" && !input.error && !snapshot.session.turnLimitReason) || input.state === "dispatching")) {
    return "working"
  }
  return undefined
}

export interface AgentSessionDefaultsHost {
  store: SessionDefaultsStore
  coordinatorOptions?: (providerId: string, model?: string) => Promise<SuperCoordinatorOptions>
  authorize?: (actor: AgentActor) => Promise<AgentActor>
}

/**
 * Durable collaboration belongs to the daemon, not to a client connection.
 * This service validates Agent requests, deduplicates operations, and routes
 * each to the module that owns it.
 */
export class AgentSessions {
  readonly journal: AgentJournal
  readonly #catalog: DaemonCatalog
  readonly #providersMeta: () => SessionDefaultsProviderInfo[]
  readonly #sessionDefaults?: AgentSessionDefaultsHost
  readonly #credentialDisconnectGraceMs?: number
  readonly #mcp?: AgentMcp
  readonly #terminals?: TerminalSessions
  readonly #quotas: AgentQuotaAuthority
  readonly #admissions: SessionAdmissions
  readonly #presence = new SessionPresence()
  readonly #pendingVisits = new Set<{ sessionId: string; connectionId: string }>()
  readonly #git = new GitInspection()
  readonly #gitOps = new GitOperations(this.#git)
  readonly #references: ComposerReferences
  readonly #discovery: AgentDiscovery
  readonly #provisioning: SessionProvisioning
  readonly #conversation: SessionConversation
  readonly #transitions: SessionTransitions
  readonly #runtimes = new Map<string, AgentRuntime>()
  readonly #operations = new Map<string, Promise<unknown>>()
  /** Reads and startup work that close() lets finish before releasing what they use. */
  readonly #inflight = new Set<Promise<unknown>>()
  readonly #unsubscribeProviders?: () => void
  readonly #closing = new AbortController()
  readonly #isClosed = () => this.#closed
  #closed = false

  constructor(catalog: DaemonCatalog, native: AgentPersistence, provider: AgentProvider = codexProvider, providers?: AgentProviders, mcp?: AgentMcp, terminals?: TerminalSessions, quotas: AgentQuotaAuthority = unavailableAgentQuotas, sessionDefaults?: AgentSessionDefaultsHost, credentialDisconnectGraceMs?: number) {
    this.#catalog = catalog
    this.journal = new AgentJournal(native)
    this.#references = new ComposerReferences(catalog, this.journal)
    this.#mcp = mcp
    this.#terminals = terminals
    this.#quotas = quotas
    this.#sessionDefaults = sessionDefaults
    this.#credentialDisconnectGraceMs = credentialDisconnectGraceMs
    this.#admissions = new SessionAdmissions(this.journal, quotas)
    const resolveProvider: ResolveAgentProvider = providers ? (id, signal) => providers.resolve(id, signal) : async id => {
      if (id !== "codex") throw new Error("Agent provider is unavailable")
      return { provider, config: { name: "Codex" } }
    }
    this.#providersMeta = providers
      ? () => providers.metadata().providers.map(({ id, name, template }) => ({ id, name, template }))
      : () => [{ id: "codex", name: "Codex", template: "codex" }]
    const configuredProviderIds = () => this.#providersMeta().map(entry => entry.id)
    this.#discovery = new AgentDiscovery(catalog, resolveProvider, configuredProviderIds, this.#closing.signal)
    this.#unsubscribeProviders = providers?.onChanged(() => this.#discovery.providersChanged())
    const host = {
      journal: this.journal,
      catalog,
      admissions: this.#admissions,
      presence: this.#presence,
      terminals,
      resolveProvider,
      resolveCreationDefaults: sessionDefaults
        ? (command: AgentCommand, targetProvider: string) => resolveCreationDefaults(
            sessionDefaults.store.get(command.actor),
            {
              provider: targetProvider,
              model: command.params.model as string | undefined,
              reasoningEffort: command.params.reasoningEffort as string | undefined,
              mode: command.params.mode as string | undefined,
              yolo: command.params.yolo as boolean | undefined,
              ...(command.params.readOnly === true ? { readOnly: true } : {}),
            },
            this.#defaultsCapabilityDeps(),
            command.actor,
          )
        : undefined,
      closed: this.#isClosed,
      runtime: (sessionId: string) => this.#runtime(sessionId),
      existingRuntime: (sessionId: string) => this.#runtimes.get(sessionId),
      forget: (sessionId: string) => {
        const runtime = this.#runtimes.get(sessionId)
        this.#runtimes.delete(sessionId)
        void runtime?.dispose()
      },
    }
    this.#provisioning = new SessionProvisioning(host)
    this.#conversation = new SessionConversation({ ...host, provisioning: this.#provisioning })
    this.#transitions = new SessionTransitions(host)
  }

  #defaultsCapabilityDeps(): SessionDefaultsCapabilityDeps {
    return {
      providers: this.#providersMeta,
      coordinatorOptions: this.#sessionDefaults?.coordinatorOptions,
      agentConfiguration: (params, actor) => this.#track(this.#discovery.configuration(params, actor)),
      authorize: this.#sessionDefaults?.authorize,
    }
  }

  /** Startup and settings changes prewarm metadata without delaying machine readiness. */
  startConfigurationCache(): void { this.#discovery.start() }

  async init(): Promise<void> {
    await this.journal.init()
    await recoverInterruptedSessions(this.journal)
  }

  onEvent(listener: (event: AgentEvent) => void): () => void { return this.journal.onEvent(listener) }
  onPreview(listener: (preview: AgentPreview) => void): () => void { return this.journal.onPreview(listener) }
  onLive(listener: (update: AgentLiveUpdate) => void): () => void { return this.journal.live.onUpdate(listener) }
  live(sessionId: string): AgentLiveUpdate | undefined { return this.journal.live.current(sessionId) }
  onPresence(listener: (update: SessionPresenceUpdate) => void): () => void { return this.#presence.onChange(listener) }
  presence(): SessionPresenceUpdate[] { return this.#presence.snapshot() }
  subscribed(sessionId: string, connectionId: string): void { this.#presence.subscribe(sessionId, connectionId) }
  unsubscribed(sessionId: string, connectionId: string): void { this.#presence.unsubscribe(sessionId, connectionId) }
  preview(sessionId: string): AgentPreview | undefined { return this.journal.preview(sessionId) }
  actor(): AgentActor { return this.journal.actor() }

  async attend(sessionId: string, connectionId: string, actor: AgentActor): Promise<void> {
    if (this.#closed || actor.kind !== "user" || !actor.userId) return
    const visit = { sessionId: recordId(sessionId, "Session ID"), connectionId }
    this.#pendingVisits.add(visit)
    try {
      await this.journal.session(sessionId)
      if (this.#closed || !this.#pendingVisits.has(visit)) return
      this.#presence.watch(sessionId, connectionId, actor.userId)
    } finally { this.#pendingVisits.delete(visit) }
    await rememberSessionViewer(this.journal, sessionId, actor.userId, this.#isClosed)
      .catch(error => console.error("Could not record a Session visitor", error))
  }

  #cancelPendingVisits(connectionId: string, sessionId?: string): void {
    for (const visit of this.#pendingVisits) {
      if (visit.connectionId === connectionId && (sessionId === undefined || visit.sessionId === sessionId)) this.#pendingVisits.delete(visit)
    }
  }

  leave(sessionId: string, connectionId: string): void {
    this.#cancelPendingVisits(connectionId, sessionId)
    for (const visit of this.#presence.visits(connectionId).filter(visit => visit.sessionId === sessionId)) {
      void rememberSessionViewer(this.journal, sessionId, visit.userId, this.#isClosed)
        .catch(error => console.error("Could not record Session activity", error))
    }
    this.#presence.unwatch(recordId(sessionId, "Session ID"), connectionId)
  }

  leaveAll(connectionId: string): void {
    this.#cancelPendingVisits(connectionId)
    for (const visit of this.#presence.visits(connectionId)) {
      void rememberSessionViewer(this.journal, visit.sessionId, visit.userId, this.#isClosed)
        .catch(error => console.error("Could not record Session activity", error))
    }
    this.#presence.disconnect(connectionId)
  }

  reconcileAdmissions(): Promise<void> {
    return this.#admissions.reconcile({
      archiveForceReleased: async session => {
        await this.#transitions.continueForceArchive(session.id).catch(error =>
          console.error(`Could not archive force-released Session ${session.id}`, error))
      },
    })
  }

  /** Stops these providers' runtimes so their executable can be replaced; a failed stop aborts the replacement. */
  async stopProviders(providerIds: string[]): Promise<void> {
    const ids = new Set(providerIds)
    const sessions = (await this.journal.list()).filter(session => ids.has(session.provider))
    await Promise.all([
      this.#discovery.invalidateProbes(),
      ...sessions.map(session => this.#runtimes.get(session.id)?.stop()),
    ])
  }

  resumeArchiving(): Promise<void> {
    // Register before awaiting journal I/O so close() drains this startup work
    // while the catalog pool is still open (fire-and-forget from openMachine).
    return this.#track((async () => {
      for (const session of await this.journal.list()) {
        if (this.#closed) return
        if (session.archiveState !== "archiving" || !["ready", "provision_failed"].includes(session.lifecycle)) continue
        await this.#transitions.continueArchive(session.id).catch(error => console.error(`Could not finish archiving Session ${session.id}`, error))
      }
    })())
  }

  /** Resumes active Sessions queued with a system auto-continue backlog input before a previous exit. */
  resumeSystemBacklogs(): Promise<void> {
    return this.#track((async () => {
      for (const session of await this.journal.systemBacklogs()) {
        if (this.#closed || session.turnLimitReason) continue
        if (session.providerSessionId && !session.capabilities?.resume) continue
        const runtime = this.#runtime(session.id)
        if (runtime.running) runtime.resumeBacklog()
        else await runtime.start().catch(error => console.error(`Could not auto-continue Session ${session.id}`, error))
      }
    })())
  }

  async runningSessions(): Promise<RunningAgentSession[]> {
    const ids = await this.journal.recoveryIds()
    if (!ids.length) return []
    const active: RunningAgentSession[] = []
    for (const page of sessionIdPages(ids)) {
      for (const snapshot of await this.journal.readMany(page)) {
        const activity = snapshotRunningActivity(snapshot, this.#provisioning.inProgress(snapshot.session.id))
        if (!activity) continue
        const users = new Set([
          snapshot.session.createdBy?.userId,
          ...snapshot.inputs.map(input => input.author.userId),
          ...(snapshot.session.viewers ?? []).map(viewer => viewer.userId),
        ].filter((id): id is string => Boolean(id)))
        active.push({
          sessionId: snapshot.session.id, workspaceId: snapshot.session.workspaceId, title: snapshot.session.title,
          activity,
          resumable: !snapshot.session.providerSessionId || Boolean(snapshot.session.capabilities?.resume),
          participantUserIds: [...users],
        })
      }
    }
    return active
  }

  async interruptRunningSessions(continuePrompt?: string): Promise<string[]> {
    const running = await this.runningSessions()
    if (!running.length) return []
    for (const item of running) {
      this.#provisioning.stopBeforeStart(item.sessionId)
      await this.#runtimes.get(item.sessionId)?.stop("interrupted")
    }
    await recoverInterruptedSessions(this.journal)
    const interrupted: string[] = []
    const systemActor: AgentActor = { ...this.journal.actor(), kind: "system" }
    for (const item of running) {
      const snapshot = await this.journal.read(item.sessionId)
      if (snapshot.turns.at(-1)?.state !== "interrupted" && snapshot.runs.at(-1)?.state !== "interrupted") continue
      interrupted.push(item.sessionId)
      if (!continuePrompt || snapshot.session.archiveState !== "active" || snapshot.session.lifecycle !== "ready" || !item.resumable) continue
      if (snapshot.inputs.some(input => input.state === "pending" && input.author.kind === "system")) continue
      await this.handle("_deskfleet/input/submit", {
        sessionId: item.sessionId, operationId: randomUUID(), content: [{ type: "text", text: continuePrompt }], delivery: "backlog", defer: true,
      }, systemActor)
    }
    return interrupted
  }

  /** Listeners close resources bound to a Worktree before its Session is archived. */
  onSessionArchive(listener: (worktreeId: string) => Promise<void>): () => void { return this.#transitions.onArchive(listener) }

  cleanupWorktree(sessionId: string, sequence: string, settings: WorktreePreferences["cleanup"], git?: string): Promise<void> {
    return this.#transitions.cleanupWorktree(sessionId, sequence, settings, git)
  }

  async watchGit(sessionId: string, _actor: AgentActor, listener: (error?: string) => void): Promise<() => void> {
    if (this.#closed) throw new Error("Agent service is stopping")
    recordId(sessionId, "Session ID")
    const observation = new AbortController()
    const stop = () => {
      if (observation.signal.aborted) return
      observation.abort()
      unsubscribe()
      this.#closing.signal.removeEventListener("abort", stop)
    }
    const unsubscribe = this.onEvent(event => {
      if (event.sessionId !== sessionId || event.kind !== "session") return
      const session = event.payload as AgentSnapshot["session"]
      if (session.lifecycle === "ready" && session.archiveState === "active") return
      listener("This Session has no active Git observation")
      stop()
    })
    this.#closing.signal.addEventListener("abort", stop, { once: true })
    try {
      const directories = await this.#worktreeDirectories(sessionId)
      const session = await this.journal.session(sessionId)
      if (session.archiveState !== "active") throw new Error("This Session has no active Git observation")
      if (observation.signal.aborted) throw new Error("Git observation was cancelled")
      // Acknowledge the subscription before discovery. Each newly observed checkout
      // invalidates any provisional status once its directory watches are live.
      void this.#git.watch(directories, listener, observation.signal).catch(error => {
        if (!observation.signal.aborted) listener(errorMessage(error))
        stop()
      })
      return stop
    } catch (error) { stop(); throw error }
  }

  async sessionDirectory(sessionId: string): Promise<string> {
    return (await this.#worktreeDirectories(sessionId))[0]!
  }

  async sessionAttachmentDirectory(sessionId: string): Promise<string> {
    const checkedId = recordId(sessionId, "Session ID")
    await this.#provisioning.ready(checkedId)
    const session = await this.journal.session(checkedId)
    requireActiveSession(session)
    if (session.lifecycle !== "ready") throw new Error("This Session has no usable execution context")
    return this.#catalog.attachments.directory(checkedId)
  }

  draftAttachmentDirectory(draftId: string): Promise<string> {
    return this.#catalog.attachments.draftDirectory(draftId)
  }

  fileGrant(userId: string, path: string): string {
    return this.#catalog.attachments.fileGrant(userId, path)
  }

  async requireActive(sessionId: string): Promise<AgentSnapshot> {
    const session = await this.journal.session(sessionId)
    requireActiveSession(session)
    if (!session.superAgent) {
      return { session, runs: [], inputs: [], turns: [], permissions: [], elicitations: [] }
    }
    const state = await this.journal.runtime(sessionId)
    requireActiveSession(state.session)
    const activeTurn = state.turns.findLast(turn => turn.state === "running" || turn.state === "starting")
    if (!activeTurn || state.inputs.some(input => input.id === activeTurn.initialInputId)) return state
    const active = await this.journal.runtime(sessionId, { inputId: activeTurn.initialInputId, includeSteering: true })
    requireActiveSession(active.session)
    return active
  }

  /** Serialize resource admission with archive, without holding a database transaction. */
  withActiveSession<T>(sessionId: string, action: () => Promise<T>): Promise<T> {
    return this.journal.serial(sessionId, async () => {
      requireActiveSession(await this.journal.session(sessionId))
      if (this.#closed) throw new Error("Agent service is stopping")
      return action()
    })
  }

  async handle(method: AgentMethod, value: unknown, actor: AgentActor): Promise<unknown> {
    if (this.#closed) throw new Error("Agent service is stopping")
    const params = requestParams(value)
    if (method === "_deskfleet/agent/configuration") return this.#track(this.#discovery.configuration(params, actor))
    if (method === "_deskfleet/agent/usage") return this.#track(this.#discovery.usage(params))
    if (method === "_deskfleet/session-defaults/get") {
      if (!this.#sessionDefaults) return emptySessionDefaultsSnapshot()
      return this.#track(evaluateSessionDefaultsSnapshot(this.#sessionDefaults.store.get(actor), this.#defaultsCapabilityDeps(), actor))
    }
    if (method === "_deskfleet/session-defaults/set") {
      if (!this.#sessionDefaults) throw new Error("Session defaults are unavailable on this host")
      return this.#track(updateSessionDefaults(this.#sessionDefaults.store, params, this.#defaultsCapabilityDeps(), actor))
    }
    if (method === "_deskfleet/session-defaults/coordinator-options") {
      const parsed = parseCoordinatorOptionsParams(params)
      if (!this.#providersMeta().some(entry => entry.id === parsed.provider)) throw new Error("Unknown coordinator provider for this machine")
      if (!this.#sessionDefaults?.coordinatorOptions) return { models: [], defaultReasoningEfforts: [] }
      return this.#track(this.#sessionDefaults.coordinatorOptions(parsed.provider, parsed.model))
    }
    if (method === "_deskfleet/session/configuration") {
      const sessionId = recordId(params.sessionId, "Session ID")
      if (params.composer !== undefined && typeof params.composer !== "boolean") throw new Error("Invalid composer discovery flag")
      await this.#provisioning.ready(sessionId)
      await this.journal.session(sessionId)
      return this.#track(this.#runtime(sessionId).configuration(this.#closing.signal, params.composer === true))
    }
    if (method === "_deskfleet/composer/references" || method === "_deskfleet/composer/resolve") return this.#composer(method, params, actor)
    if (method === "_deskfleet/session/list") return this.journal.list()
    if (method === "_deskfleet/session/subscribe") {
      const id = recordId(params.sessionId, "Session ID")
      return params.compact === true ? this.journal.viewerSnapshot(id) : this.journal.read(id)
    }
    if (method === "_deskfleet/session/verify-history") return this.#track(verifySessionHistory(this.journal, params, this.#closing.signal))
    if (method === "_deskfleet/session/history") {
      const sessionId = recordId(params.sessionId, "Session ID")
      const cursor = requiredString(params.afterSeq, "history cursor")
      if (!/^[0-9]+$/u.test(cursor)) throw new Error("Invalid history cursor")
      if (params.limit !== undefined && (!Number.isSafeInteger(params.limit) || Number(params.limit) <= 0)) throw new Error("Invalid history page size")
      const bytes = typeof params.pageBytes === "number" ? params.pageBytes : undefined
      return this.journal.history(sessionId, cursor, params.limit as number | undefined,
        params.contentPage !== undefined ? Math.min(bytes ?? 256 * 1024, 256 * 1024) : bytes, params.tail === true)
    }
    if (method === "_deskfleet/command/get") {
      return this.journal.command(requiredString(params.operationId, "operation ID"))
    }
    if (method === "_deskfleet/git/branches" || method === "_deskfleet/git/prepare"
      || method === "_deskfleet/git/status" || method === "_deskfleet/git/diff"
      || method === "_deskfleet/git/stage" || method === "_deskfleet/git/unstage"
      || method === "_deskfleet/git/commit" || method === "_deskfleet/git/push"
      || method === "_deskfleet/git/log" || method === "_deskfleet/git/commit-detail"
      || method === "_deskfleet/git/commit-diff") return this.#gitQuery(method, params, actor)
    const operationId = requiredString(params.operationId, "operation ID")
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u.test(operationId)) throw new Error("Invalid operation ID")
    // Requests sharing an id are checked after the first completes; no caller
    // can adopt another actor's in-flight operation merely by guessing its id.
    const predecessor = this.#operations.get(operationId) ?? Promise.resolve()
    const pending = predecessor.catch(() => {}).then(() => this.#command(method, params, actor, operationId))
    this.#operations.set(operationId, pending)
    void pending.finally(() => { if (this.#operations.get(operationId) === pending) this.#operations.delete(operationId) }).catch(() => {})
    return pending
  }

  async close(): Promise<void> {
    this.#closed = true
    this.#unsubscribeProviders?.()
    this.#closing.abort(new Error("Agent service is stopping"))
    this.#git.close()
    const stopping = Promise.allSettled([this.#discovery.close(), ...[...this.#runtimes.values()].map(runtime => runtime.stop())])
    await Promise.allSettled(this.#inflight)
    await Promise.allSettled(this.#operations.values())
    await this.#provisioning.settle()
    await this.#transitions.settle()
    // A Resume accepted before shutdown may have been waiting for an earlier
    // Stop. Once accepted commands settle, close any generation they restarted.
    const restarted = await Promise.allSettled([...this.#runtimes.values()].map(runtime => runtime.stop()))
    const errors = [...await stopping, ...restarted].flatMap(result => result.status === "rejected" ? [result.reason] : [])
    await Promise.allSettled([...this.#runtimes.values()].map(runtime => runtime.dispose()))
    if (errors.length) throw new AggregateError(errors, "Could not stop Agent sessions")
  }

  async #composer(method: "_deskfleet/composer/references" | "_deskfleet/composer/resolve", params: Record<string, unknown>, actor: AgentActor): Promise<unknown> {
    const sessionReference = method === "_deskfleet/composer/references" ? params.kind === "session"
      : Array.isArray(params.references) && params.references.some(reference => reference?.kind === "session")
    let allowSessionReferences = !!this.#mcp && actor.kind === "user" && !!actor.userId && !!actor.deviceId
    if (allowSessionReferences && sessionReference && params.sessionId !== undefined) {
      const creation = (await this.journal.commands(recordId(params.sessionId, "Session ID")))
        .find(command => command.isCanonical && (command.method === "_deskfleet/session/create" || command.method === "_deskfleet/session/fork"))
      // Existing providers inherit their initiating actor's MCP delegation,
      // even when a different authenticated viewer later opens the Session.
      allowSessionReferences = creation?.actor.kind === "user" && !!creation.actor.userId && !!creation.actor.deviceId
    }
    if (params.sessionId !== undefined) await this.#provisioning.ready(recordId(params.sessionId, "Session ID"))
    if (method === "_deskfleet/composer/references") return this.#references.search(params, allowSessionReferences)
    if (!allowSessionReferences && sessionReference) {
      throw new Error("Session references require the built-in MCP server and an authenticated user")
    }
    return this.#references.resolve(params)
  }

  async #gitQuery(
    method:
      | "_deskfleet/git/branches" | "_deskfleet/git/prepare" | "_deskfleet/git/status" | "_deskfleet/git/diff"
      | "_deskfleet/git/stage" | "_deskfleet/git/unstage" | "_deskfleet/git/commit" | "_deskfleet/git/push"
      | "_deskfleet/git/log" | "_deskfleet/git/commit-detail" | "_deskfleet/git/commit-diff",
    params: Record<string, unknown>,
    actor: AgentActor,
  ): Promise<unknown> {
    if (method === "_deskfleet/git/branches") {
      const workspaceId = recordId(params.workspaceId, "Workspace ID")
      const directory = (await this.#workspaceDirectories(workspaceId))[0]
      if (!directory) throw new Error("Unknown local workspace")
      return this.#git.branches(workspaceId, directory.path)
    }
    if (method === "_deskfleet/git/prepare") {
      if (actor.kind !== "user" || !actor.userId || !actor.deviceId) throw new Error("A verified user and login session are required")
      const workspaceId = recordId(params.workspaceId, "Workspace ID")
      const context = params.context
      if (context !== "worktree" && context !== "directory") throw new Error("Invalid Session context")
      const confirmationToken = params.confirmationToken === undefined ? undefined : requiredString(params.confirmationToken, "confirmation token")
      const directories = await this.#workspaceDirectories(workspaceId)
      if (!directories.length) throw new Error("Unknown local workspace")
      return this.#track(prepareGitWorkspace(workspaceId, directories, context, confirmationToken))
    }
    const sessionId = recordId(params.sessionId, "Session ID")
    const directories = await this.#worktreeDirectories(sessionId)
    if (method === "_deskfleet/git/stage" || method === "_deskfleet/git/unstage"
      || method === "_deskfleet/git/commit" || method === "_deskfleet/git/push") {
      if (actor.kind !== "user" || !actor.userId || !actor.deviceId) throw new Error("A verified user and login session are required")
      const repositoryId = requiredString(params.repositoryId, "repository ID")
      const expectedCheckout = parseExpectedCheckout(params.expectedCheckout)
      if (method === "_deskfleet/git/stage" || method === "_deskfleet/git/unstage") {
        if (params.all !== undefined && typeof params.all !== "boolean") throw new Error("Invalid Git stage all flag")
        if (params.paths !== undefined && (!Array.isArray(params.paths) || !params.paths.every(item => typeof item === "string"))) {
          throw new Error("Invalid Git paths")
        }
        const request = {
          sessionId,
          repositoryId,
          expectedCheckout,
          ...(params.all !== undefined ? { all: params.all } : {}),
          ...(params.paths !== undefined ? { paths: params.paths as string[] } : {}),
        }
        return this.#track(method === "_deskfleet/git/stage"
          ? this.#gitOps.stage(request, directories)
          : this.#gitOps.unstage(request, directories))
      }
      const workspaceTrusted = await this.#catalog.isSessionWorkspaceTrusted(sessionId)
      if (method === "_deskfleet/git/commit") {
        if (typeof params.message !== "string") throw new Error("Commit message is required")
        if (params.amend !== undefined && typeof params.amend !== "boolean") throw new Error("Invalid Git amend flag")
        return this.#track(this.#gitOps.commit({
          sessionId,
          repositoryId,
          expectedCheckout,
          message: params.message,
          ...(params.amend !== undefined ? { amend: params.amend } : {}),
        }, directories, workspaceTrusted))
      }
      if (params.remote !== undefined && typeof params.remote !== "string") throw new Error("Invalid Git remote")
      if (params.branch !== undefined && typeof params.branch !== "string") throw new Error("Invalid Git branch")
      if (params.setUpstream !== undefined && typeof params.setUpstream !== "boolean") throw new Error("Invalid Git upstream flag")
      return this.#track(this.#gitOps.push({
        sessionId,
        repositoryId,
        expectedCheckout,
        ...(params.remote !== undefined ? { remote: params.remote } : {}),
        ...(params.branch !== undefined ? { branch: params.branch } : {}),
        ...(params.setUpstream !== undefined ? { setUpstream: params.setUpstream } : {}),
      }, directories, workspaceTrusted))
    }
    if (method === "_deskfleet/git/log") {
      const repositoryId = requiredString(params.repositoryId, "repository ID")
      if (params.scope !== undefined && params.scope !== "head" && params.scope !== "all") throw new Error("Invalid Git log scope")
      if (params.limit !== undefined && (!Number.isSafeInteger(params.limit) || Number(params.limit) <= 0)) throw new Error("Invalid Git log limit")
      if (params.skip !== undefined && (!Number.isSafeInteger(params.skip) || Number(params.skip) < 0)) throw new Error("Invalid Git log offset")
      return readGitLog({
        sessionId,
        repositoryId,
        ...(params.scope ? { scope: params.scope } : {}),
        ...(params.limit !== undefined ? { limit: params.limit as number } : {}),
        ...(params.skip !== undefined ? { skip: params.skip as number } : {}),
      }, directories)
    }
    if (method === "_deskfleet/git/commit-detail") {
      return readCommitDetail({
        sessionId,
        repositoryId: requiredString(params.repositoryId, "repository ID"),
        oid: requiredString(params.oid, "commit OID"),
      }, directories)
    }
    if (method === "_deskfleet/git/commit-diff") {
      if (params.previousPath !== undefined && typeof params.previousPath !== "string") throw new Error("Invalid Git previous file path")
      if (params.ignoreWhitespace !== undefined && typeof params.ignoreWhitespace !== "boolean") throw new Error("Invalid Git whitespace flag")
      return readCommitFileDiff({
        sessionId,
        repositoryId: requiredString(params.repositoryId, "repository ID"),
        oid: requiredString(params.oid, "commit OID"),
        path: requiredString(params.path, "file path"),
        ...(params.previousPath ? { previousPath: params.previousPath } : {}),
        ...(params.ignoreWhitespace === true ? { ignoreWhitespace: true } : {}),
      }, directories)
    }
    const mode = params.mode
    if (mode !== undefined && mode !== "base" && mode !== "uncommitted") throw new Error("Invalid Git mode")
    const effectiveMode = mode ?? "uncommitted"
    const baseBranch = effectiveMode === "base" ? await this.#sessionBaseBranch(sessionId) : undefined
    if (method === "_deskfleet/git/status") {
      if (params.force !== undefined && typeof params.force !== "boolean") throw new Error("Invalid Git refresh flag")
      const workspaceTrusted = await this.#catalog.isSessionWorkspaceTrusted(sessionId)
      return this.#git.status(sessionId, directories, params.force === true, effectiveMode, baseBranch, workspaceTrusted)
    }
    const kind = params.kind
    if (kind !== "branch" && kind !== "staged" && kind !== "unstaged" && kind !== "untracked") throw new Error("Invalid Git diff kind")
    if (kind === "branch" && effectiveMode !== "base") throw new Error("Invalid Git diff kind")
    if (params.ignoreWhitespace !== undefined && typeof params.ignoreWhitespace !== "boolean") throw new Error("Invalid Git whitespace flag")
    if (params.includeContext !== undefined && typeof params.includeContext !== "boolean") throw new Error("Invalid Git context flag")
    return this.#git.diff({
      sessionId,
      repositoryId: requiredString(params.repositoryId, "repository ID"),
      path: requiredString(params.path, "file path"),
      kind,
      ...(mode ? { mode } : {}),
      ...(params.ignoreWhitespace === true ? { ignoreWhitespace: true } : {}),
      ...(params.includeContext === true ? { includeContext: true } : {}),
    }, directories, baseBranch)
  }

  /**
   * What the command audit records in place of an answer.
   *
   * A digest binds a reused operation ID to the same answer, but a digest of a
   * secret is itself secret-bearing: unsalted, unstretched, over a
   * user-chosen passphrase, and audit commands sync upstream. So answers to a
   * request with a secret field get a constant marker and no derived value at
   * all. The cost is narrow: a client that reuses one operation ID with two
   * different secrets is no longer detected as a conflict and instead replays
   * idempotently, which is safe, where a crackable fingerprint is not.
   */
  async #auditedResponse(params: Record<string, unknown>): Promise<Record<string, unknown>> {
    const sessionId = typeof params.sessionId === "string" ? params.sessionId : undefined
    const elicitationId = typeof params.elicitationId === "string" ? params.elicitationId : undefined
    const request = sessionId && elicitationId
      ? await this.journal.runtime(sessionId, { elicitationId })
        .then(snapshot => snapshot.elicitations.find(entry => entry.id === elicitationId)?.request)
        // An unreadable Session must not downgrade into fingerprinting a secret.
        .catch(() => undefined)
      : undefined
    return auditedElicitationResponse(request, params.response,
      value => createHash("sha256").update(canonicalJson(value)).digest("hex"))
  }

  async #command(method: AgentMethod, params: Record<string, unknown>, actor: AgentActor, operationId: string): Promise<unknown> {
    // Bind retries to the same answers without placing secret response values
    // in the command audit, including rejected or malformed submissions.
    const auditParams = method === "_deskfleet/elicitation/respond"
      ? { ...params, response: await this.#auditedResponse(params) } : params
    const existing = await this.journal.command(operationId)
    if (existing) return this.#replay(existing, method, auditParams, actor, operationId)
    const command: AgentCommand = {
      id: await this.journal.id(), operationId, actor, method, params: auditParams,
      isCanonical: true, status: "accepted", receivedAt: timestamp(),
      ...(method === "_deskfleet/session/create"
        ? (params.workspaceId === undefined ? {} : { workspaceId: recordId(params.workspaceId, "Workspace ID") })
        : { sessionId: recordId(params.sessionId, "Session ID") }),
    }
    try {
      if (method === "_deskfleet/session/create") return await this.#provisioning.create(command)
      if (method === "_deskfleet/session/fork") return await this.#provisioning.fork(command)
      if (method === "_deskfleet/session/rename") return await renameSession(this.journal, command, this.#isClosed)
      if (method === "_deskfleet/session/read") return await markSessionRead(this.journal, command, this.#isClosed)
      if (method === "_deskfleet/session/unread") return await markSessionUnread(this.journal, command, this.#isClosed)
      if (method === "_deskfleet/input/submit") return await this.#conversation.submit(command)
      if (method === "_deskfleet/input/steer" || method === "_deskfleet/input/withdraw" || method === "_deskfleet/input/retry") return await this.#conversation.updateInput(command)
      if (method === "_deskfleet/permission/respond") return await this.#conversation.decide(command)
      if (method === "_deskfleet/turn/cancel") return await this.#conversation.cancel(command)
      if (method === "_deskfleet/elicitation/respond") {
        recordId(params.elicitationId, "Question ID")
        // The audit keeps only a fingerprint; the Agent receives the answer itself.
        return await this.#runtime(command.sessionId!).elicitations.respond(command, params.response)
      }
      await this.journal.saveCommand(command)
      const sessionId = command.sessionId!
      if (method === "_deskfleet/session/configure" || method === "_deskfleet/session/switch-agent"
        || method === "_deskfleet/session/resume" || method === "_deskfleet/session/archive"
        || method === "_deskfleet/session/restore" || method === "_deskfleet/session/delete") {
        await this.#provisioning.ready(sessionId)
      }
      const session = await this.journal.session(sessionId)
      if (this.#closed) throw new Error("Agent service is stopping")
      if (session.lifecycle === "deleting" && method !== "_deskfleet/session/delete") throw new Error("Session deletion is in progress")
      if (method === "_deskfleet/session/archive" || method === "_deskfleet/session/restore") return await this.#transitions.transition(command)
      if (method === "_deskfleet/session/delete") return await this.#transitions.delete(command)
      requireActiveSession(session)
      if (method === "_deskfleet/session/configure") {
        if (params.provider !== undefined && params.provider !== session.provider) throw new Error("A Session's Agent cannot be changed")
        validateAgentConfigurationSelection(params)
        const result = await this.#runtime(sessionId).configure(params as AgentConfigurationSelection)
        await this.journal.complete(command, result)
        return result
      }
      if (method === "_deskfleet/session/switch-agent") {
        const provider = requiredString(params.provider, "Agent provider")
        validateProviderId(provider)
        const runtime = this.#runtime(sessionId)
        await runtime.switchAgent(provider)
        // Start the replacement so its configuration replaces the previous Agent's catalog.
        if (!this.#closed) await runtime.start().catch(() => {})
        const snapshot = await this.journal.read(sessionId)
        await this.journal.complete(command, snapshot)
        return snapshot
      }
      if (method === "_deskfleet/session/yolo") return await this.#conversation.setYolo(command)
      if (method === "_deskfleet/session/resume") {
        this.#provisioning.allowStart(sessionId)
        if (session.lifecycle !== "ready") throw new Error("This Session has no usable execution context")
        await this.#runtime(sessionId).start(this.#provisioning.initialSelection(sessionId))
        this.#provisioning.clearInitialSelection(sessionId)
      } else if (method === "_deskfleet/session/stop") {
        this.#provisioning.stopBeforeStart(sessionId)
        await this.#runtime(sessionId).stop()
      } else throw new Error("Unknown Agent operation")
      const snapshot = await this.journal.read(sessionId)
      await this.journal.complete(command, snapshot)
      return snapshot
    } catch (error) {
      const saved = await this.journal.command(operationId)
      if (!saved || saved.status === "accepted") {
        await this.journal.saveCommand({ ...(saved ?? command), status: "failed", error: errorMessage(error), completedAt: timestamp() })
      }
      throw error
    }
  }

  /** A repeated operation returns its recorded outcome, or resumes a transition it left unfinished. */
  async #replay(existing: AgentCommand, method: AgentMethod, auditParams: Record<string, unknown>, actor: AgentActor, operationId: string): Promise<unknown> {
    if (existing.method !== method || canonicalJson(existing.actor) !== canonicalJson(actor) || canonicalJson(existing.params) !== canonicalJson(auditParams)) {
      await this.journal.saveCommand({
        id: await this.journal.id(), operationId, actor, method, params: auditParams, isCanonical: false,
        sessionId: existing.sessionId,
        conflictingCommandId: existing.id, status: "rejected", error: "Operation ID was reused with different parameters or identity",
        receivedAt: timestamp(), completedAt: timestamp(),
      })
      throw new Error("Operation ID was reused with different parameters or identity")
    }
    if (existing.status === "completed") {
      if (!isSnapshotReference(existing.result)) return existing.result
      if (returnsSessionUpdate(method)) return { session: await this.journal.session(existing.result.sessionId) }
      return method === "_deskfleet/session/yolo"
        ? this.journal.viewerSnapshot(existing.result.sessionId)
        : this.journal.read(existing.result.sessionId)
    }
    if (existing.sessionId && (method === "_deskfleet/session/create"
      || method === "_deskfleet/session/fork" && existing.sessionId !== existing.params.sessionId)) return this.journal.read(existing.sessionId)
    if ((method === "_deskfleet/session/archive" || method === "_deskfleet/session/restore") && existing.status === "accepted" && existing.sessionId) return this.#transitions.transition(existing)
    if (method === "_deskfleet/session/delete" && existing.status === "accepted" && existing.sessionId) {
      if ((await this.journal.list()).some(session => session.id === existing.sessionId)) return this.#transitions.delete(existing)
      await this.journal.complete(existing, null)
      return null
    }
    if (existing.status === "accepted" && existing.result) return existing.result
    throw new Error(existing.error ?? "This operation was already accepted; refresh its recorded state before continuing")
  }

  #runtime(sessionId: string): AgentRuntime {
    let runtime = this.#runtimes.get(sessionId)
    if (!runtime) {
      if (this.#closed) throw new Error("Agent service is stopping")
      runtime = new AgentRuntime(this.journal, this.#catalog, this.#discovery, sessionId, this.#mcp, this.#terminals, this.#quotas, {
        attached: id => this.#presence.attached(id),
        onChange: listener => this.#presence.onAttachmentChange(listener),
      }, this.#credentialDisconnectGraceMs)
      this.#runtimes.set(sessionId, runtime)
    }
    return runtime
  }

  async #track<T>(pending: Promise<T>): Promise<T> {
    this.#inflight.add(pending)
    try { return await pending } finally { this.#inflight.delete(pending) }
  }

  /** The directories of a Workspace's main Worktree, in their configured order. */
  async #workspaceDirectories(workspaceId: string) {
    const workspace = (await this.#catalog.native.snapshot()).workspaces.find(value => value.id === workspaceId)
    return workspace?.worktrees.find(worktree => !worktree.sessionId)?.directories ?? []
  }

  async #sessionBaseBranch(sessionId: string): Promise<string | undefined> {
    const creation = (await this.journal.commands(sessionId))
      .find(command => command.isCanonical && command.method === "_deskfleet/session/create")
    const baseBranch = creation?.params.baseBranch
    return typeof baseBranch === "string" && baseBranch.trim() ? baseBranch.trim() : undefined
  }

  /** Waits for provisioning; only a ready Session has directories to work in. */
  async #worktreeDirectories(sessionId: string): Promise<string[]> {
    const checkedId = recordId(sessionId, "Session ID")
    await this.#provisioning.ready(checkedId)
    const session = await this.journal.session(checkedId)
    if (session.lifecycle !== "ready") throw new Error("This Session has no usable execution context")
    const directories = (await this.#catalog.sessionWorktree(checkedId))?.directories.map(directory => directory.path) ?? []
    if (!directories[0]) throw new Error("Session worktree is unavailable")
    return directories
  }
}
