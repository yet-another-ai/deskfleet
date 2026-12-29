import type { DeskfleetDesktopApi } from "@deskfleet/client/desktop-api"
import type { AgentInput, AgentMethods, AgentSessionContext, AgentSessionRecord, AgentSessionUpdate, AgentSnapshot } from "@deskfleet/protocol/agent"
import { cloneFnJSON } from "@vueuse/core"
import { ref, watch, type Ref } from "vue"
import { useAccountSession } from "../composables/useAccountSession.ts"
import { getClientInstallationId, hasActiveGrantForInstallation } from "../services/workspace-agent-follow-up.ts"
import { useWorkspaceAgentMode } from "../services/workspace-agent-navigation.ts"
import { captureAnalyticsContext } from "../services/analytics.ts"
import type { SessionCapacityDetails } from "../services/entitlement-events.ts"
import { useAgentDraftConfiguration } from "./agent-sessions-draft-configuration.ts"
import { useAgentSessionOperations, type AgentSessionOperationsOptions } from "./agent-sessions-operations.ts"
import type { SubmittedAgentDraft } from "./agent-sessions-shared.ts"
import type { useProvidersStore } from "./providers.ts"

interface SessionActionsOptions extends AgentSessionOperationsOptions {
  providers: ReturnType<typeof useProvidersStore>
  platformClient: Pick<DeskfleetDesktopApi, "target">
  sessions: Ref<Record<string, AgentSessionRecord>>
  deletedSessions: ReadonlySet<string>
}

/** Session and input commands share one ledger across every pane on the machine. */
export function useAgentSessionActions(options: SessionActionsOptions) {
  const { providers, platformClient, sessions, deletedSessions, sessionUpdated, snapshotReceived, call } = options
  const { operations, commandReceived, mutation, reconcileOperations, createSession, updateWatermark, ...composer } = useAgentSessionOperations(options)
  const { drafts, checkOperation } = composer
  const { draftYoloOverride, applySessionDefaultsToDraft, ...defaults } = useAgentDraftConfiguration(providers, call)
  const { draftConfiguration, draftYolo, sessionDefaults, resetDraftOverrides } = defaults
  const lastMarkedUnread = ref<Record<string, { seq: string; token: number }>>({})
  let unreadToken = 0

  watch(() => providers.providers, () => {
    if (sessionDefaults.value) applySessionDefaultsToDraft(sessionDefaults.value)
  })

  async function capacityAction<T extends AgentSessionUpdate>(action: "create" | "fork" | "restore", details: SessionCapacityDetails, run: () => Promise<T>): Promise<T> {
    const track = captureAnalyticsContext()
    track("session_action", { action, outcome: "attempt", ...details })
    try {
      const snapshot = await run()
      track("session_action", {
        action, outcome: "success", context: snapshot.session.context, scope: snapshot.session.workspaceId ? "workspace" : "machine",
        ...(action === "create" ? { provider: snapshot.session.provider } : {}),
      })
      return snapshot
    } catch (reason) {
      track("session_action", { action, outcome: "failure", ...details })
      throw reason
    }
  }
  const account = useAccountSession()
  const workspaceAgentMode = useWorkspaceAgentMode()
  function followUpOriginParam(workspaceId: string | undefined): { followUpInstallationId?: string } {
    if (!workspaceId || !workspaceAgentMode.value) return {}
    const scope = {
      serverUrl: account?.account.value.serverUrl,
      userId: account?.account.value.user?.id,
      teamId: platformClient.target?.teamId ?? account?.teamId.value,
      machineId: platformClient.target?.id,
    }
    if (!hasActiveGrantForInstallation(scope)) return {}
    return { followUpInstallationId: getClientInstallationId() }
  }
  async function create(
    workspaceId: string | undefined, title: string, context: AgentSessionContext, provider: string,
    baseBranch?: string, baseRevisions?: AgentMethods["_deskfleet/session/create"]["params"]["baseRevisions"],
    enableYolo = draftYolo.value, options?: { deferStartup?: boolean; cwd?: string; superAgent?: boolean },
  ): Promise<AgentSnapshot> {
    const choices = draftConfiguration.value.provider === provider ? draftConfiguration.value : undefined
    const revisions = workspaceId && context === "worktree" && baseRevisions ? cloneFnJSON(baseRevisions) : undefined
    const branch = !revisions && workspaceId && context === "worktree" ? baseBranch?.trim() : undefined
    const cwd = context === "directory" ? options?.cwd?.trim() : undefined
    const explicitApproval = draftYoloOverride.value === false || sessionDefaults.value?.defaults.toolApproval === "auto"
    const snapshot = await capacityAction("create", { context, scope: workspaceId ? "workspace" : "machine" }, () => createSession({
      workspaceId: workspaceId || undefined, title, provider, context,
      cwd: cwd || undefined, baseBranch: branch || undefined, baseRevisions: revisions,
      deferStartup: options?.deferStartup || undefined,
      yolo: enableYolo || (explicitApproval ? false : undefined),
      superAgent: options?.superAgent || undefined,
      ...followUpOriginParam(workspaceId),
      model: choices?.model, reasoningEffort: choices?.reasoningEffort, mode: choices?.mode, configValues: choices?.configValues,
    }))
    resetDraftOverrides()
    applySessionDefaultsToDraft(sessionDefaults.value)
    snapshotReceived(snapshot, "_deskfleet/session/create")
    return snapshot
  }
  async function fork(sessionId: string, context: AgentSessionContext, expectedTurnId?: string): Promise<AgentSnapshot> {
    const pending = Object.values(operations.value).find(op => op.method === "_deskfleet/session/fork" && op.sessionId === sessionId)
    const source = sessions.value[sessionId]
    const snapshot = await capacityAction("fork", {
      context, scope: source ? (source.workspaceId ? "workspace" : "machine") : undefined,
    }, () => pending
      ? checkOperation(pending.operationId) as Promise<AgentSnapshot>
      : mutation("_deskfleet/session/fork", { sessionId, context, ...(expectedTurnId && { expectedTurnId }), ...followUpOriginParam(source?.workspaceId) }))
    snapshotReceived(snapshot, "_deskfleet/session/fork")
    return snapshot
  }
  const submit = async (sessionId: string, content: string | AgentInput["content"], delivery: "backlog" | "steer", turnId?: string, draftText?: string | null, submittedDraft?: SubmittedAgentDraft) => {
    const track = captureAnalyticsContext()
    const blocks = typeof content === "string" ? [{ type: "text" as const, text: content }] : content
    const trackedText = draftText === null ? undefined : (draftText ?? (typeof content === "string" ? content : (drafts.value[sessionId] ?? "")))
    track("input_submitted", { outcome: "attempt", delivery })
    try {
      const result = await mutation("_deskfleet/input/submit", {
        sessionId, content: blocks, delivery, ...(turnId ? { turnId } : {}),
      }, trackedText, submittedDraft)
      track("input_submitted", { outcome: "success", delivery })
      return result
    } catch (reason) {
      track("input_submitted", { outcome: "failure", delivery })
      throw reason
    }
  }
  const steer = (sessionId: string, inputId: string, turnId: string) => mutation("_deskfleet/input/steer", { sessionId, inputId, turnId })
  const withdraw = (sessionId: string, inputId: string) => mutation("_deskfleet/input/withdraw", { sessionId, inputId })
  const retry = (sessionId: string, inputId: string) => mutation("_deskfleet/input/retry", { sessionId, inputId })
  const cancel = (sessionId: string, turnId: string) => mutation("_deskfleet/turn/cancel", { sessionId, turnId })
  async function stop(sessionId: string): Promise<void> { snapshotReceived(await mutation("_deskfleet/session/stop", { sessionId })) }
  async function markRead(sessionId: string, throughSeq: string): Promise<void> {
    delete lastMarkedUnread.value[sessionId]
    const update = await updateWatermark(sessionId, throughSeq)
    if (update) sessionUpdated(update)
  }
  async function markUnread(sessionId: string): Promise<void> {
    const update = await updateWatermark(sessionId)
    if (!update) return
    const seq = update.session.markedUnreadSeq ?? update.session.lastCompletedSeq
    if (seq) lastMarkedUnread.value[sessionId] = { seq, token: ++unreadToken }
    sessionUpdated(update)
  }
  async function rename(sessionId: string, title: string): Promise<void> {
    const pending = Object.values(operations.value).find(operation => operation.method === "_deskfleet/session/rename"
      && operation.sessionId === sessionId && operation.params.title === title)
    if (pending) await checkOperation(pending.operationId)
    else sessionUpdated(await mutation("_deskfleet/session/rename", { sessionId, title }))
  }
  async function setYolo(sessionId: string, enabled: boolean): Promise<void> {
    const pending = Object.values(operations.value).find(op =>
      op.method === "_deskfleet/session/yolo" && op.sessionId === sessionId && op.params.enabled === enabled)
    if (pending) await checkOperation(pending.operationId)
    else snapshotReceived(await mutation("_deskfleet/session/yolo", { sessionId, enabled }))
  }

  // Double clicks and a second surface share the original command. If its
  // outcome is unknown, consult the ledger before retrying the same intent.
  const lifecycle = new Map<string, { method: string; done: Promise<void> }>()
  function changeLifecycle(sessionId: string, method: "_deskfleet/session/archive" | "_deskfleet/session/restore" | "_deskfleet/session/delete", run: () => Promise<void>): Promise<void> {
    const active = lifecycle.get(sessionId)
    if (active) return active.method === method ? active.done : active.done.then(() => changeLifecycle(sessionId, method, run))
    if (deletedSessions.has(sessionId)) return method === "_deskfleet/session/delete" ? Promise.resolve() : Promise.reject(new Error("Session deleted"))
    const pending = Object.values(operations.value).find(op => op.sessionId === sessionId &&
      (op.method === "_deskfleet/session/archive" || op.method === "_deskfleet/session/restore" || op.method === "_deskfleet/session/delete"))
    // A conflicting click cannot implicitly replay a destructive command
    // whose response was lost. Keep its original Check result action.
    if (pending && pending.method !== method) return Promise.reject(new Error(pending.error ?? pending.method))
    const done = (pending ? checkOperation(pending.operationId).then(() => {}) : run()).finally(() => lifecycle.delete(sessionId))
    lifecycle.set(sessionId, { method, done })
    return done
  }
  const archive = (sessionId: string) => changeLifecycle(sessionId, "_deskfleet/session/archive", async () => {
    const track = captureAnalyticsContext()
    sessionUpdated(await mutation("_deskfleet/session/archive", { sessionId }))
    track("session_action", { action: "archive", outcome: "success" })
  })
  const restore = (sessionId: string) => changeLifecycle(sessionId, "_deskfleet/session/restore", async () => {
    const session = sessions.value[sessionId]
    const details: SessionCapacityDetails = session
      ? { context: session.context, scope: session.workspaceId ? "workspace" : "machine" } : {}
    sessionUpdated(await capacityAction("restore", details, () => mutation("_deskfleet/session/restore", { sessionId })))
  })
  const remove = (sessionId: string) => changeLifecycle(sessionId, "_deskfleet/session/delete", async () => {
    await mutation("_deskfleet/session/delete", { sessionId })
  })

  return {
    operations, commandReceived, mutation, reconcileOperations,
    actions: {
      ...composer, ...defaults, lastMarkedUnread, markRead, markUnread,
      create, fork, submit, steer, withdraw, retry, cancel, stop, rename, setYolo, archive, restore, remove,
    },
  }
}
