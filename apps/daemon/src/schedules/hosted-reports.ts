import { toUSVString } from "node:util"
import type { ScheduledTask, ScheduleRun } from "@deskfleet/protocol/schedule"
import type { AgentJournal } from "../agent/store.ts"
import { classifyJournalReadError, inspectTurnOwnership, readTurnAssistantOutput } from "../super-agent/follow-up-evidence.ts"

// Only RemoteMcp can attach this key. RPC clients and model arguments are JSON.
export const hostedSubscription = Symbol("hostedScheduleSubscription")

export function notificationPolicy(subscription: string | undefined, value: unknown): ScheduledTask["notifyOn"] {
  if (value === undefined) return subscription ? "every_run" : undefined
  if (!subscription) throw new Error("A notification policy requires an existing hosted chat subscription")
  if (value === "every_run" || value === "exceptions_only") return value
  throw new Error("Unknown schedule notification policy")
}

export const reportInstructions = [
  "Finish this scheduled job with the checks run and any failures. Never include secrets.",
  'End with one line "DeskFleet outcome: success", "DeskFleet outcome: failure" or "DeskFleet outcome: blocked".',
  "Only report success if the requested checks passed.",
].join(" ")

type Outcome = NonNullable<ScheduleRun["outcome"]>
export interface HostedReport {
  title: string
  state: ScheduleRun["state"]
  scheduledFor: string
  sessionId?: string
  turnId?: string
  error?: string
  outcome?: Outcome
  report?: string
}

export function reportedOutcome(text: string): Outcome {
  const label = /^DeskFleet outcome: (success|failure|blocked)$/iu.exec(text.trim().split("\n").at(-1)?.trim() ?? "")
  switch (label?.[1]?.toLowerCase()) {
    case "success": return "reported_success"
    case "failure": return "reported_failure"
    case "blocked": return "reported_blocked"
    default: return "unverified"
  }
}

export async function buildHostedReport(
  journal: Pick<AgentJournal, "read" | "history">, run: ScheduleRun, title: string, userId: string,
): Promise<HostedReport> {
  // Slicing UTF-16 can bisect an emoji. Normalize before freezing the
  // payload because the gateway rejects unpaired surrogates in JSON.
  const facts: HostedReport = {
    title: toUSVString(title), state: run.state, scheduledFor: run.scheduledFor,
    ...(run.sessionId && { sessionId: run.sessionId }),
    ...(run.turnId && { turnId: run.turnId }),
    ...(run.error && { error: toUSVString(run.error.slice(0, 1024)) }),
  }
  if (run.state !== "completed") return facts
  facts.outcome = "unverified"
  if (!run.sessionId || !run.inputId || !run.turnId) return facts
  const snapshot = await journal.read(run.sessionId).catch(error => {
    if (classifyJournalReadError(error) === "not_found") return null
    throw error
  })
  if (!snapshot) return facts
  const turn = snapshot.turns.find(row => row.id === run.turnId)
  if (!turn || turn.initialInputId !== run.inputId || turn.state !== "completed" || snapshot.session.archiveState !== "active") return facts
  const ownership = inspectTurnOwnership(snapshot, turn.id, userId)
  if (!ownership.readable || ownership.inputIds.length !== 1) return facts
  const final = await readTurnAssistantOutput(journal, snapshot, turn.id, { requireTerminal: true })
  if (!final.complete || !final.outputSource || !["final_answer", "untagged_tail", "untagged"].includes(final.outputSource)) return facts
  facts.report = toUSVString(final.text.slice(-6000))
  facts.outcome = reportedOutcome(final.text)
  return facts
}
