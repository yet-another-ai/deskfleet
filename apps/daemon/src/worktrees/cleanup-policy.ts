import type { AgentSnapshot } from "@deskfleet/protocol/agent"
import type { WorktreePreferences } from "@deskfleet/protocol/worktree-preferences"
import type { AgentCleanupState } from "../agent/store.ts"

export type CleanupPolicyInput = AgentSnapshot | AgentCleanupState

const DAY = 86_400_000
const GIT_CLEANUP_IDLE_MS = DAY

function toCleanupState(input: CleanupPolicyInput): AgentCleanupState {
  if ("busy" in input) return input
  const latestInput = input.inputs.reduce<string | undefined>((latest, item) =>
    !latest || Date.parse(item.createdAt) > Date.parse(latest) ? item.createdAt : latest, undefined)
  const latestTurn = input.turns.at(-1)
  return {
    session: input.session,
    busy: input.turns.some(turn => ["starting", "running", "cancelling"].includes(turn.state))
      || input.runs.some(run => run.state === "starting" || run.state === "stopping")
      || input.inputs.some(item => ["pending", "dispatching", "uncertain"].includes(item.state))
      || input.permissions.some(permission => permission.state === "pending")
      || input.elicitations.some(elicitation => elicitation.state === "pending"),
    ...(latestInput ? { latestInputCreatedAt: latestInput } : {}),
    ...(latestTurn ? { latestTurn: { state: latestTurn.state, startedAt: latestTurn.startedAt, ...(latestTurn.endedAt ? { endedAt: latestTurn.endedAt } : {}) } } : {}),
  }
}

function lastSessionActivity(state: AgentCleanupState): number {
  const activity = [
    state.session.updatedAt,
    state.session.createdAt,
    ...(state.latestInputCreatedAt ? [state.latestInputCreatedAt] : []),
    ...(state.latestTurn ? [state.latestTurn.startedAt, ...(state.latestTurn.endedAt ? [state.latestTurn.endedAt] : [])] : []),
    ...(state.session.viewers ?? []).map(viewer => viewer.seenAt),
  ]
  return Math.max(...activity.map(value => Date.parse(value)))
}

export function cleanupSessionIdle(input: CleanupPolicyInput): boolean {
  const state = toCleanupState(input)
  if (state.session.context !== "worktree") return false
  if (state.session.archiveState === "archived" && state.session.lifecycle === "provision_failed") return true
  if (state.session.lifecycle !== "ready") return false
  // Explicit archive already stopped all execution; its retained backlog is history.
  if (state.session.archiveState === "archived") return true
  return !state.busy
}

/** Completion and activity come from durable records, including after daemon restart. */
export function cleanupTimeReason(input: CleanupPolicyInput, settings: WorktreePreferences["cleanup"], now: number): "archived" | "inactive" | "settled" | undefined {
  const state = toCleanupState(input)
  if (!cleanupSessionIdle(state)) return
  if (state.session.archiveState === "archived") return settings.archived ? "archived" : undefined
  if (state.session.archiveState !== "active") return
  const lastActivity = lastSessionActivity(state)
  if (settings.inactive && Number.isFinite(lastActivity) && now - lastActivity >= settings.inactiveDays * DAY) return "inactive"
  const turn = state.latestTurn
  if (settings.settled && turn?.state === "completed" && turn.endedAt
    && now - Date.parse(turn.endedAt) >= settings.settledDays * DAY) return "settled"
}

/** Do not remove a newly allocated checkout before its first task has finished and it has stayed idle. */
export function cleanupGitEligible(input: CleanupPolicyInput, now = Date.now()): boolean {
  const state = toCleanupState(input)
  if (!cleanupSessionIdle(state) || state.session.archiveState !== "active"
    || state.latestTurn?.state !== "completed") return false
  const lastActivity = lastSessionActivity(state)
  return Number.isFinite(lastActivity) && now - lastActivity >= GIT_CLEANUP_IDLE_MS
}
