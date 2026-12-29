import type { AgentSnapshot } from "@deskfleet/protocol/agent"
import type { ScheduleRun, ScheduledTask } from "@deskfleet/protocol/schedule"
import {
  classifyJournalReadError,
  inspectTurnOwnership,
  readTurnAssistantOutput,
  type TurnOutputReadResult,
  type TurnToolActivity,
} from "./follow-up-evidence.ts"
import type {
  FollowUpDeliveryPolicy,
  FollowUpEvidenceAvailability,
  FollowUpRunRecord,
} from "@deskfleet/protocol/super-agent-follow-up"
import { activeTurn, type SuperWorkers } from "./worker.ts"

type ScheduleRunEvidenceStatus =
  | "concluded"
  | "in_progress"
  | "progress_only_no_conclusion"
  | "incomplete"
  | "no_output"
  | "failed"
  | "interrupted"
  | "skipped"
  | "restricted"
  | "deleted"

export interface ScheduleRunEvidence {
  runId: string
  scheduleId: string
  scheduleTitle: string
  status: FollowUpRunRecord["status"]
  startedAt: string
  finishedAt?: string
  scheduledFor?: string
  sessionId?: string
  inputId?: string
  turnId?: string
  deliveryPolicy?: FollowUpDeliveryPolicy
  deliveredToMainChat: boolean
  evidenceAvailability: FollowUpEvidenceAvailability
  evidenceStatus: ScheduleRunEvidenceStatus
  /** Substantive final conclusion text — populated ONLY when `evidenceStatus === "concluded"`. */
  conclusion?: string
  /** Concrete live or pre-conclusion progress (tools, commentary, milestone, pending approval). */
  progress?: string
  recentTools?: TurnToolActivity[]
  pendingAttention?: string
  summarySource: "follow_up_summary" | "run_turn_evidence" | "native_status"
  error?: string
}

const PLACEHOLDER_SUMMARY_RE = /^(?:Running scheduled task "|".*" finished \([^)]+\) while SA (?:follow-up|background follow-up) .*; not pushed to main chat\.|Run completed with no text output\.|「.*」已结束，但(?:未产出正文结论|仅包含非正文内容)|".*" finished, but (?:only (?:an opening acknowledgement|progress commentary) was recorded|no concise conclusion text was extracted)|".*" finished with only an intermediate milestone|This turn includes input from another member|".*" finished, but its execution session was deleted|Partial output captured for "|".*" finished, but its full turn transcript could not be read completely)/u

function isSubstantivePersistedSummary(run: FollowUpRunRecord): boolean {
  const summary = run.summary.trim()
  if (!summary) return false
  if (run.status === "claimed" || run.status === "running") return false
  if (run.evidenceAvailability === "restricted" || run.evidenceAvailability === "deleted" || run.evidenceAvailability === "partial") return false
  return !PLACEHOLDER_SUMMARY_RE.test(summary)
}

function pendingTurnAttention(snapshot: AgentSnapshot, turnId: string): string | undefined {
  const perm = snapshot.permissions.find(p => p.turnId === turnId && p.state === "pending")
  if (perm) return `Waiting for permission approval: ${perm.request.toolCall.title ?? perm.request.toolCall.toolCallId}`
  const q = snapshot.elicitations.find(e => e.turnId === turnId && e.state === "pending")
  if (q) return `Waiting for user answer: ${q.request.message}`
  return undefined
}

function describeTurnProgress(read: TurnOutputReadResult, pendingAttention?: string): string | undefined {
  const parts: string[] = []
  if (pendingAttention) parts.push(pendingAttention)
  if (read.recentTools?.length) {
    const tools = read.recentTools.map(t => `${t.title} (${t.status})`).join(", ")
    parts.push(`Tools: ${tools}`)
  }
  if (read.progressText?.trim()) {
    parts.push(read.progressText.trim().slice(0, 1200))
  }
  return parts.length ? parts.join(" · ") : undefined
}

function isFinalOutputSource(source: TurnOutputReadResult["outputSource"]): boolean {
  return source === "final_answer" || source === "untagged_tail" || source === "untagged"
}

interface Inspection {
  userId: string
  task: ScheduledTask
  persistedRuns: FollowUpRunRecord[]
  journal: SuperWorkers["journal"]
  runId?: string
  limit?: number
  historyPageSize?: number
  historyMaxPages?: number
}

interface Candidate {
  runId: string
  startedAt: string
  status: FollowUpRunRecord["status"]
  nativeRun?: ScheduleRun
  persisted?: FollowUpRunRecord
}

/** Match the native execution and its follow-up by exact run ID, including runs retained only in history. */
export async function inspectScheduleRunsWithEvidence(params: Inspection): Promise<ScheduleRunEvidence[]> {
  const byRunId = new Map<string, Candidate>()
  for (const nativeRun of params.task.runs) {
    const { id, startedAt, state } = nativeRun
    byRunId.set(id, { runId: id, startedAt, status: state, nativeRun })
  }
  for (const persisted of params.persistedRuns) {
    const runId = persisted.runId ?? persisted.runKey.replace(/^run:/u, "")
    const nativeRun = byRunId.get(runId)?.nativeRun
    const status = nativeRun?.state === "completed" && persisted.status === "restricted"
      ? "restricted"
      : nativeRun?.state ?? persisted.status
    byRunId.set(runId, { runId, nativeRun, persisted, status, startedAt: nativeRun?.startedAt ?? persisted.startedAt })
  }

  if (params.runId) {
    const run = byRunId.get(params.runId)
    return run ? [await inspectRun(params, run)] : []
  }

  const limit = Math.max(1, Math.min(20, params.limit ?? 5))
  const recent = [...byRunId.values()].sort((a, b) => b.startedAt.localeCompare(a.startedAt) || a.runId.localeCompare(b.runId))
  const results: ScheduleRunEvidence[] = []
  for (const run of recent.slice(0, limit)) results.push(await inspectRun(params, run))
  return results
}

async function inspectRun(params: Inspection, run: Candidate): Promise<ScheduleRunEvidence> {
  const { task, journal, userId } = params
  const { runId, startedAt, status, nativeRun, persisted } = run
  const sessionId = nativeRun?.sessionId ?? persisted?.sessionId ?? persisted?.evidenceRefs?.sessionId
  const inputId = nativeRun?.inputId ?? persisted?.inputId ?? persisted?.evidenceRefs?.inputId
  const turnId = persisted?.turnId ?? persisted?.evidenceRefs?.turnId
  const finishedAt = nativeRun?.finishedAt ?? persisted?.finishedAt
  const scheduledFor = nativeRun?.scheduledFor ?? persisted?.scheduledFor
  const error = nativeRun?.error ?? persisted?.error
  const inProgress = status === "claimed" || status === "running"
  const withoutTurn = status === "failed" || status === "interrupted" ? status : "no_output"

  const base = {
    runId,
    scheduleId: task.id,
    scheduleTitle: task.title,
    status,
    startedAt,
    ...(scheduledFor ? { scheduledFor } : {}),
    ...(persisted?.deliveryPolicy ? { deliveryPolicy: persisted.deliveryPolicy } : {}),
    deliveredToMainChat: persisted?.delivered === true,
  }
  const refs = {
    ...(sessionId ? { sessionId } : {}),
    ...(inputId ? { inputId } : {}),
  }
  const recorded = { ...base, ...(finishedAt ? { finishedAt } : {}) }

  if (persisted && status === "completed" && isSubstantivePersistedSummary(persisted)) {
    return {
      ...recorded,
      ...refs,
      ...(turnId ? { turnId } : {}),
      evidenceAvailability: persisted.evidenceAvailability,
      evidenceStatus: "concluded",
      conclusion: persisted.summary.trim(),
      summarySource: "follow_up_summary",
    }
  }
  if (status === "skipped") {
    return {
      ...recorded,
      ...refs,
      evidenceAvailability: sessionId ? "available" : "restricted",
      evidenceStatus: "skipped",
      summarySource: persisted ? "follow_up_summary" : "native_status",
      error: error || "Skipped because the previous scheduled run was still active.",
    }
  }
  if (!sessionId) {
    return {
      ...recorded,
      evidenceAvailability: "restricted",
      evidenceStatus: inProgress ? "in_progress" : withoutTurn,
      ...(inProgress ? { progress: "Scheduled run claimed; waiting for execution session to start (no conclusion yet)." } : {}),
      ...(error ? { error } : {}),
      summarySource: "native_status",
    }
  }

  let snapshot: AgentSnapshot
  try {
    snapshot = await journal.read(sessionId)
  } catch (readErr) {
    const deleted = classifyJournalReadError(readErr) === "not_found"
    return {
      ...recorded,
      ...refs,
      evidenceAvailability: deleted ? "deleted" : "partial",
      evidenceStatus: deleted ? "deleted" : inProgress ? "in_progress" : "no_output",
      summarySource: "native_status",
      error: deleted
        ? "Execution session was deleted; original run evidence is unavailable."
        : "Execution session evidence is temporarily unavailable.",
    }
  }

  // An explicit reference must never fall back to an unrelated turn in a shared session.
  const input = inputId ? snapshot.inputs.find(item => item.id === inputId) : undefined
  const targetId = turnId || input?.turnId
  const turn = targetId
    ? snapshot.turns.find(item => item.id === targetId)
    : inputId
      ? snapshot.turns.findLast(item => item.initialInputId === inputId)
      : snapshot.turns.length === 1 ? snapshot.turns[0] : undefined
  const availability = snapshot.session.archiveState === "active" ? "available" : "archived"
  if (!turn) {
    const waiting = inProgress || input?.state === "pending" || input?.state === "dispatching"
    return {
      ...recorded,
      ...refs,
      evidenceAvailability: availability,
      evidenceStatus: waiting ? "in_progress" : withoutTurn,
      ...(waiting ? { progress: "Queued in execution session; waiting for the Agent turn to start (no conclusion yet)." } : {}),
      ...(error || input?.error ? { error: error ?? input?.error } : {}),
      summarySource: "run_turn_evidence",
    }
  }

  const execution = { ...base, ...refs, turnId: turn.id, summarySource: "run_turn_evidence" as const }
  if (!inspectTurnOwnership(snapshot, turn.id, userId).readable) {
    return {
      ...execution,
      ...(finishedAt ? { finishedAt } : {}),
      status: "restricted",
      evidenceAvailability: "restricted",
      evidenceStatus: "restricted",
      error: "This run's turn includes input from another member or lacks verified author attribution; cannot read its content.",
    }
  }

  const read = await readTurnAssistantOutput(journal, snapshot, turn.id, {
    pageSize: params.historyPageSize,
    maxPages: params.historyMaxPages,
  })
  const pendingAttention = pendingTurnAttention(snapshot, turn.id)
  const progress = describeTurnProgress(read, pendingAttention)
  const evidence = {
    ...execution,
    evidenceAvailability: read.complete ? availability : "partial",
    ...(read.recentTools?.length ? { recentTools: read.recentTools } : {}),
  } as const
  if (activeTurn(turn) || inProgress) {
    return {
      ...evidence,
      status: pendingAttention ? "attention" : "running",
      evidenceStatus: "in_progress",
      progress: progress ?? "Running in execution session; no final conclusion yet.",
      ...(pendingAttention ? { pendingAttention } : {}),
    }
  }

  const finished = {
    ...evidence,
    status: "completed",
    ...(finishedAt || turn.endedAt ? { finishedAt: finishedAt ?? turn.endedAt } : {}),
  } as const
  if (turn.state === "failed" || turn.state === "cancelled" || turn.state === "interrupted" || status === "failed" || status === "interrupted") {
    const effectiveStatus = turn.state === "interrupted" || status === "interrupted" ? "interrupted" : "failed"
    return {
      ...finished,
      status: effectiveStatus,
      evidenceStatus: effectiveStatus,
      ...(progress ? { progress } : {}),
      error: error ?? turn.error ?? (turn.state === "cancelled" ? "Scheduled turn was cancelled." : "Scheduled execution did not complete."),
    }
  }

  const text = read.text.trim()
  if (!read.complete) {
    const excerpt = text ? `Partial output excerpt: ${text.slice(0, 1200)}` : undefined
    const incompleteProgress = [progress, excerpt].filter(Boolean).join(" · ")
    return {
      ...finished,
      evidenceStatus: "incomplete",
      ...(incompleteProgress ? { progress: incompleteProgress } : {}),
      error: "Full turn transcript could not be read completely; no confirmed final conclusion is available.",
    }
  }
  if (isFinalOutputSource(read.outputSource) && text) {
    return { ...finished, evidenceStatus: "concluded", conclusion: text.slice(0, 4000) }
  }
  if (read.outputSource === "milestone" || read.outputSource === "commentary" || read.outputSource === "ack" || read.recentTools?.length) {
    return {
      ...finished,
      evidenceStatus: "progress_only_no_conclusion",
      progress: progress ?? "Only intermediate progress was recorded; no formal final conclusion was produced.",
    }
  }
  return { ...finished, evidenceStatus: "no_output" }
}

/** Render a concise, substantive run line for main-chat inspect responses (never just a bare link). */
export function formatRunEvidenceLine(item: ScheduleRunEvidence): string {
  const header = `- Run \`${item.runId}\` (${item.startedAt}${item.finishedAt ? ` → ${item.finishedAt}` : ""}) · ${item.status}`
  const quietNote = item.deliveryPolicy === "exceptions_only" && !item.deliveredToMainChat && item.evidenceStatus === "concluded"
    ? " [exceptions_only · recorded quietly, not pushed]"
    : ""
  if (item.evidenceStatus === "concluded" && item.conclusion) {
    return `${header}${quietNote}: ${item.conclusion}`
  }
  if (item.evidenceStatus === "in_progress") {
    return `${header} [In progress — no final conclusion yet]: ${item.progress ?? "Running."}`
  }
  if (item.evidenceStatus === "progress_only_no_conclusion") {
    return `${header} [Finished — progress only, no final conclusion]: ${item.progress ?? "Only intermediate progress was recorded."}`
  }
  if (item.evidenceStatus === "incomplete") {
    return `${header} [Incomplete evidence — no confirmed conclusion]: ${item.error ?? "Full turn transcript could not be read completely."}${item.progress ? ` (${item.progress})` : ""}`
  }
  if (item.evidenceStatus === "failed" || item.evidenceStatus === "interrupted" || item.evidenceStatus === "skipped") {
    return `${header}: ${item.error ?? item.status}${item.progress ? ` (${item.progress})` : ""}`
  }
  if (item.evidenceStatus === "restricted" || item.evidenceStatus === "deleted") {
    return `${header}: ${item.error ?? item.evidenceStatus}`
  }
  return `${header}: Completed with no text output.`
}
