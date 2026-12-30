import type { AgentActor } from "@deskfleet/protocol/agent"
import type { ScheduleRun, ScheduledTask } from "@deskfleet/protocol/schedule"
import type { HostedReport } from "./hosted-reports.ts"

export interface StoredRun extends ScheduleRun {
  createOperationId: string
  inputOperationId: string
  ownerUserId?: string
  manualRunByUserId?: string
  scheduleVersion?: number
  notifyOn?: ScheduledTask["notifyOn"]
  pendingReport?: HostedReport
  reportOnly?: true
  /** Set once auto-archive succeeds so a later restore does not re-archive. */
  autoArchived?: true
}
export interface StoredTask extends Omit<ScheduledTask, "lastRun" | "runs"> {
  actor: AgentActor
  createdByActor?: AgentActor
  subscription?: string
  version?: number
  targetVersion?: number
  /**
   * Automatic `nextRunAt` held while a directory Workspace was busy. Survives past
   * misfire grace so the occurrence still runs once the Workspace clears.
   */
  deferredHold?: string
  runs: StoredRun[]
}

/** Explicit field allowlist guarantees private follow-up/ownership metadata never enters public snapshots or MCP. */
export function publicRun(run: StoredRun): ScheduleRun {
  return {
    id: run.id,
    state: run.state,
    scheduledFor: run.scheduledFor,
    startedAt: run.startedAt,
    ...(run.finishedAt !== undefined ? { finishedAt: run.finishedAt } : {}),
    ...(run.sessionId !== undefined ? { sessionId: run.sessionId } : {}),
    ...(run.inputId !== undefined ? { inputId: run.inputId } : {}),
    ...(run.turnId !== undefined ? { turnId: run.turnId } : {}),
    ...(run.error !== undefined ? { error: run.error } : {}),
    ...(run.state === "completed" && run.reportDelivery && { outcome: run.outcome ?? "unverified" }),
    ...(run.reportDelivery && { reportDelivery: run.reportDelivery }),
  }
}

export function publicTask(task: StoredTask): ScheduledTask {
  const runs = task.runs.filter(run => !run.reportOnly).map(publicRun)
  return {
    id: task.id,
    ...(task.subscription && { reportsToChat: true, notifyOn: task.notifyOn }),
    title: task.title,
    prompt: task.prompt,
    workspaceId: task.workspaceId,
    enabled: task.enabled,
    ...(task.yolo === true ? { yolo: true } : {}),
    ...(task.archiveCompleted === false ? { archiveCompleted: false } : {}),
    target: structuredClone(task.target),
    trigger: structuredClone(task.trigger),
    createdAt: task.createdAt,
    updatedAt: task.updatedAt,
    ...(task.nextRunAt !== undefined ? { nextRunAt: task.nextRunAt } : {}),
    runs,
    ...(runs[0] ? { lastRun: { ...runs[0] } } : {}),
  }
}

export function shouldArchiveCompleted(task: StoredTask): boolean {
  return task.target.kind === "new" && task.archiveCompleted !== false
}

export function targetKindOf(task: Pick<StoredTask, "target">): "worktree" | "directory" | "existing" {
  return task.target.kind === "existing" ? "existing" : task.target.context
}

/** Directory holds only apply to new directory Sessions still due for that held deadline. */
export function directoryHoldActive(task: Pick<StoredTask, "target" | "nextRunAt" | "deferredHold">, scheduledFor?: string): boolean {
  const due = scheduledFor ?? task.nextRunAt
  return task.target.kind === "new"
    && task.target.context === "directory"
    && due !== undefined
    && task.deferredHold === due
}

export function runMatchesTarget(task: StoredTask, run: StoredRun): boolean {
  if (run.state === "claimed") return (run.scheduleVersion ?? 1) >= (task.targetVersion ?? 1)
  return task.target.kind === "existing"
    ? run.sessionId === task.target.sessionId
    : (run.scheduleVersion ?? 1) >= (task.targetVersion ?? 1)
}
