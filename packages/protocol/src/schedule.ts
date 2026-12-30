import { validateAgentConfigurationSelection, type AgentConfigurationSelection } from "./agent-configuration.ts"
import { resourceId } from "./catalog.ts"
import { validateProviderId } from "./provider.ts"

export type ScheduleTrigger =
  | { kind: "manual" }
  | { kind: "interval"; minutes: number }
  | { kind: "daily"; time: string; timeZone: string }
  | { kind: "weekly"; time: string; timeZone: string; weekdays: number[] }

export type ScheduleTarget =
  | { kind: "new"; provider: string; context: "worktree" | "directory"; baseBranch?: string; configuration?: AgentConfigurationSelection }
  | { kind: "existing"; sessionId: string }

export interface ScheduleInput {
  title: string
  prompt: string
  workspaceId: string
  enabled: boolean
  /** When true, dispatched Sessions auto-approve permission requests (YOLO). Absent or false keeps the previous approval behavior. */
  yolo?: boolean
  /**
   * When false, completed new-Session runs stay active. Absent or true archives the
   * Session after the run finishes (and any hosted report settles) when the worktree is clean.
   * Existing-Session targets ignore this field.
   */
  archiveCompleted?: boolean
  target: ScheduleTarget
  trigger: ScheduleTrigger
}

export interface ScheduleRun {
  id: string
  state: "claimed" | "running" | "completed" | "failed" | "interrupted" | "skipped"
  scheduledFor: string
  startedAt: string
  finishedAt?: string
  sessionId?: string
  inputId?: string
  turnId?: string
  error?: string
  /** Execution state and the worker's own assessment are distinct. */
  outcome?: "reported_success" | "reported_failure" | "reported_blocked" | "unverified"
  reportDelivery?: "pending" | "delivered" | "unavailable" | "not_requested"
}

export interface ScheduledTask extends ScheduleInput {
  id: string
  reportsToChat?: boolean
  /** Applies only to schedules with a hosted conversation subscription. */
  notifyOn?: "every_run" | "exceptions_only"
  createdAt: string
  updatedAt: string
  nextRunAt?: string
  runs: ScheduleRun[]
  lastRun?: ScheduleRun
}

export interface ScheduleMethods {
  scheduleList: { params: Record<string, never>; result: ScheduledTask[] }
  scheduleCreate: { params: { schedule: ScheduleInput; operationId?: string; scheduleId?: string }; result: ScheduledTask }
  scheduleUpdate: { params: { scheduleId: string; changes: Partial<ScheduleInput>; operationId?: string; cancelPrevious?: boolean }; result: ScheduledTask }
  scheduleDelete: { params: { scheduleId: string; operationId?: string }; result: null }
  scheduleRun: { params: { scheduleId: string; operationId?: string }; result: ScheduleRun }
}
export const SCHEDULE_METHODS = new Set<string>(["scheduleList", "scheduleCreate", "scheduleUpdate", "scheduleDelete", "scheduleRun"])

/** Daemon-internal durable event emitted atomically alongside schedule mutations for private SA subscribers. */
export interface SchedulePrivateEvent {
  id: string
  kind: "run_started" | "run_finished" | "run_skipped" | "schedule_created" | "schedule_updated" | "schedule_deleted"
  scheduleId: string
  scheduleTitle: string
  scheduleVersion: number
  workspaceId: string
  targetKind: "worktree" | "directory" | "existing"
  targetSessionId?: string
  ownerUserId: string
  previousOwnerUserId?: string
  editorUserId?: string
  scopeChanged?: boolean
  manualRunByUserId?: string
  runId?: string
  runState?: ScheduleRun["state"]
  scheduledFor?: string
  startedAt?: string
  finishedAt?: string
  sessionId?: string
  inputId?: string
  error?: string
  createdAt: string
}

export interface ScheduleCommandReceipt {
  operationId: string
  method: "scheduleCreate" | "scheduleUpdate" | "scheduleDelete" | "scheduleRun"
  actorUserId: string
  paramsHash: string
  scheduleId: string
  status: "completed" | "deleted"
  result: ScheduledTask | ScheduleRun | null
  createdAt: string
}

export function scheduleOperationId(value: unknown): string | undefined {
  if (value === undefined) return undefined
  if (typeof value !== "string" || !value.trim() || value.length > 256 || /[\x00-\x1f]/u.test(value)) {
    throw new Error("Invalid schedule operation ID")
  }
  return value.trim()
}

export function schedulePlannedId(value: unknown): string | undefined {
  if (value === undefined) return undefined
  if (typeof value !== "string" || !/^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/iu.test(value)) {
    throw new Error("Invalid planned schedule ID")
  }
  return value.toLowerCase()
}

export function scheduleObject(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Expected schedule parameters")
  return value as Record<string, unknown>
}

function nonempty(value: unknown, name: string, maximum: number): string {
  if (typeof value !== "string" || !value.trim() || value.length > maximum || value.includes("\0")) throw new Error(`Invalid schedule ${name}`)
  return value.trim()
}

export function scheduleTrigger(value: unknown): ScheduleTrigger {
  const trigger = scheduleObject(value)
  if (trigger.kind === "manual") return { kind: "manual" }
  if (trigger.kind === "interval") {
    if (!Number.isSafeInteger(trigger.minutes) || Number(trigger.minutes) < 1 || Number(trigger.minutes) > 525_600) throw new Error("Schedule interval must be between 1 and 525600 minutes")
    return { kind: "interval", minutes: trigger.minutes as number }
  }
  if (trigger.kind !== "daily" && trigger.kind !== "weekly") throw new Error("Invalid schedule trigger")
  const time = scheduleTime(trigger.time)
  const timeZone = nonempty(trigger.timeZone, "time zone", 100)
  try { new Intl.DateTimeFormat("en", { timeZone }).format() }
  catch { throw new Error("Invalid schedule time zone") }
  if (trigger.kind === "daily") return { kind: "daily", time, timeZone }
  if (!Array.isArray(trigger.weekdays) || !trigger.weekdays.length || trigger.weekdays.some(day => !Number.isInteger(day) || day < 0 || day > 6)) throw new Error("Choose at least one weekday between 0 (Sunday) and 6")
  return { kind: "weekly", time, timeZone, weekdays: [...new Set(trigger.weekdays as number[])].sort() }
}

/** Browser time controls may report seconds. Schedules persist minute precision. */
function scheduleTime(value: unknown): string {
  if (typeof value !== "string") throw new Error("Schedule time must use HH:mm")
  const match = /^([01]\d|2[0-3]):([0-5]\d)(?::[0-5]\d(?:\.\d+)?)?$/u.exec(value)
  const hour = match?.[1]
  const minute = match?.[2]
  if (!hour || !minute) throw new Error("Schedule time must use HH:mm")
  return `${hour}:${minute}`
}

export function scheduleInput(value: unknown): ScheduleInput {
  const input = scheduleObject(value)
  resourceId(input.workspaceId)
  if (typeof input.enabled !== "boolean") throw new Error("Invalid schedule enabled state")
  if (input.yolo !== undefined && typeof input.yolo !== "boolean") throw new Error("Invalid schedule YOLO flag")
  if (input.archiveCompleted !== undefined && typeof input.archiveCompleted !== "boolean") {
    throw new Error("Invalid schedule archiveCompleted flag")
  }
  const target = scheduleObject(input.target)
  if (target.baseBranch !== undefined && (target.kind !== "new" || target.context !== "worktree")) {
    throw new Error("A scheduled base branch requires a new worktree")
  }
  let parsed: ScheduleTarget
  if (target.kind === "existing") {
    resourceId(target.sessionId)
    parsed = { kind: "existing", sessionId: target.sessionId as string }
  } else if (target.kind === "new") {
    validateProviderId(target.provider)
    if (target.context !== "worktree" && target.context !== "directory") throw new Error("Invalid scheduled Session context")
    parsed = { kind: "new", provider: target.provider as string, context: target.context }
    if (target.baseBranch !== undefined) parsed.baseBranch = nonempty(target.baseBranch, "base branch", 1024)
    if (target.configuration !== undefined) {
      const config = scheduleObject(target.configuration)
      validateAgentConfigurationSelection(config)
      parsed.configuration = Object.fromEntries(["model", "reasoningEffort", "mode", "configValues"].filter(key => config[key] !== undefined).map(key => [key, config[key]]))
    }
  } else throw new Error("Invalid schedule target")
  // Omit false so legacy payloads and older readers stay byte-compatible when YOLO is unused.
  // Omit archiveCompleted unless false so default auto-archive stays compact for new-Session targets.
  return { title: nonempty(input.title, "title", 200), prompt: nonempty(input.prompt, "prompt", 100_000), workspaceId: input.workspaceId as string,
    enabled: input.enabled, ...(input.yolo === true ? { yolo: true } : {}),
    ...(input.archiveCompleted === false ? { archiveCompleted: false } : {}),
    target: parsed, trigger: scheduleTrigger(input.trigger) }
}

function sameScheduleConfiguration(
  left: ScheduleTarget & { kind: "new" },
  right: ScheduleTarget & { kind: "new" },
): boolean {
  const a = left.configuration
  const b = right.configuration
  if (a === b) return true
  if (!a || !b) return !a && !b
  if (a.model !== b.model || a.reasoningEffort !== b.reasoningEffort || a.mode !== b.mode) return false
  const leftValues = a.configValues ?? {}
  const rightValues = b.configValues ?? {}
  const leftKeys = Object.keys(leftValues).sort()
  const rightKeys = Object.keys(rightValues).sort()
  if (leftKeys.length !== rightKeys.length) return false
  return leftKeys.every((key, index) => key === rightKeys[index] && leftValues[key] === rightValues[key])
}

export function sameScheduleTarget(left: ScheduleTarget, right: ScheduleTarget): boolean {
  return left.kind === "existing"
    ? right.kind === "existing" && left.sessionId === right.sessionId
    : right.kind === "new"
      && left.context === right.context
      && left.provider === right.provider
      && left.baseBranch === right.baseBranch
      && sameScheduleConfiguration(left, right)
}
