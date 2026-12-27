import { createConversationProjector } from "./conversation-projector.ts"
import type { AgentSessionSummary } from "@deskfleet/client/central"
import { isRemoteMcpTool } from "./remote-mcp-tool.ts"
import { isSessionMcpTool } from "./session-mcp-tool.ts"
import type { AgentElicitation, AgentEvent, AgentInput, AgentPermission, AgentSessionRecord, AgentSnapshot, AgentTurn } from "@deskfleet/protocol/agent"
import type { CompactionUpdate, PlanUpdateContent, SessionMessage, SubagentUpdate } from "@agentclientprotocol/sdk/unstable"

export type SessionUnreadKind = "completed" | "manual"

/** Distinguishes newly completed AI turns from sessions a person explicitly marked unread. */
export function sessionUnreadKind(
  session: Pick<AgentSessionRecord, "lastCompletedSeq" | "lastReadSeq" | "markedUnreadSeq"> | undefined,
): SessionUnreadKind | false {
  const completed = session?.lastCompletedSeq
  if (!completed || BigInt(completed) <= BigInt(session?.lastReadSeq ?? "0")) return false
  return session?.markedUnreadSeq === completed ? "manual" : "completed"
}

/** Merges unread indicators across a group, giving newly completed results priority over manual marks. */
export function mergeSessionUnreadKind(
  left: SessionUnreadKind | false | undefined,
  right: SessionUnreadKind | false | undefined,
): SessionUnreadKind | false {
  if (left === "completed" || right === "completed") return "completed"
  if (left === "manual" || right === "manual") return "manual"
  return false
}

/** A completion remains unread until any viewer acknowledges it on the owning daemon. */
export function sessionIsUnread(session: Pick<AgentSessionRecord, "lastCompletedSeq" | "lastReadSeq"> | undefined): boolean {
  return BigInt(session?.lastCompletedSeq ?? "0") > BigInt(session?.lastReadSeq ?? "0")
}

/** A read completion can be marked unread when its sequence is positive. */
export function sessionCanMarkUnread(session: Pick<AgentSessionRecord, "lastCompletedSeq" | "lastReadSeq"> | undefined): boolean {
  const completed = session?.lastCompletedSeq
  return !!completed && BigInt(completed) > 0n && !sessionIsUnread(session)
}

type Content = AgentInput["content"]
export interface AgentTerminalOutput {
  terminalId: string
  output: string
  cwd?: string
  status: "running" | "exited"
  exitCode?: number | null
  signal?: string | null
}
export type ConversationTool = AgentPermission["request"]["toolCall"] & { terminals?: Record<string, AgentTerminalOutput> }

type StepIdentity = { id: string; turnId?: string; providerSessionId?: string }
type MessageEntry = StepIdentity & { kind: "message"; role: "assistant" | "thought" | "user"; content: Content; messageId?: string }
type ToolEntry = StepIdentity & { kind: "tool"; tool: ConversationTool; permission?: AgentPermission }
type PlanEntry = StepIdentity & { kind: "plan"; entries: { content: string; status: string; _meta?: Record<string, unknown> | null }[] }
type ElicitationEntry = StepIdentity & { kind: "elicitation"; elicitation: AgentElicitation }
export type StructuredPlanEntry = StepIdentity & { kind: "structured_plan"; plan: PlanUpdateContent }
export type CompactionEntry = StepIdentity & { kind: "compaction"; compaction: CompactionUpdate }
export type SessionMessageEntry = StepIdentity & { kind: "session_message"; message: SessionMessage }
export type SubagentEntry = StepIdentity & { kind: "subagent"; session: SubagentUpdate; steps: ConversationStep[] }
export type ConversationStep = MessageEntry | ToolEntry | PlanEntry | ElicitationEntry | StructuredPlanEntry | CompactionEntry | SessionMessageEntry | SubagentEntry

/** Child transcript entries keep their own preview/disclosure targets. */
export function containsConversationEntry(step: ConversationStep, id: string): boolean {
  return step.id === id || step.kind === "subagent" && step.steps.some(child => containsConversationEntry(child, id))
}
export type ConversationActivityStep = ToolEntry | (MessageEntry & { role: "thought" })
export interface ConversationActivity {
  id: string
  kind: "activity"
  steps: ConversationActivityStep[]
}

/** Fold adjacent tools and thoughts, keeping remote and session orchestration cards directly visible. */
export function groupResponseActivity(steps: ConversationStep[]): (ConversationStep | ConversationActivity)[] {
  const groups: (ConversationStep | ConversationActivity)[] = []
  let activity: ConversationActivity | undefined
  for (const step of steps) {
    if ((step.kind === "tool" && !isRemoteMcpTool(step.tool) && !isSessionMcpTool(step.tool)) || (step.kind === "message" && step.role === "thought")) {
      if (!activity) {
        activity = { id: step.id, kind: "activity", steps: [] }
        groups.push(activity)
      }
      activity.steps.push(step as ConversationActivityStep)
    } else {
      activity = undefined
      groups.push(step)
    }
  }
  // A single tool or thought already has its own disclosure.
  return groups.map(group => group.kind === "activity" && group.steps.length === 1 ? group.steps[0]! : group)
}

export type ConversationInput = Pick<AgentInput, "id" | "author" | "content" | "state" | "actualDelivery" | "dispatcher" | "turnId" | "createdAt" | "deliveredAt">
export type ConversationTurn = Pick<AgentTurn, "id" | "state" | "endedAt" | "error"> & { startedAt?: string }

export type ConversationEntry =
  | { id: string; kind: "input"; input: ConversationInput }
  | ConversationStep
  | { id: string; kind: "turn"; turn: ConversationTurn }

export function readableValue(value: unknown): string {
  if (typeof value === "string") return value
  return value === undefined ? "" : JSON.stringify(value, null, 2)
}

/** Rebuild from committed event order; live ACP mirrors are deliberately excluded. */
export function projectConversation(events: AgentEvent[], snapshot: AgentSnapshot): ConversationEntry[] {
  return createConversationProjector()(events, snapshot)
}

/** Agent output between two user messages; a steered turn spans several responses. */
export interface ConversationResponse {
  id: string
  kind: "response"
  turnId?: string
  turn?: ConversationTurn
  steps: ConversationStep[]
  /** Bounds of this response within its turn; absent while unknown or still running. */
  startedAt?: string
  endedAt?: string
  /** Whether the turn is still producing this response. */
  live: boolean
  /** Whether this response ends its turn and therefore carries the turn outcome. */
  last: boolean
  /** The reader page ends before the response's turn-end event. */
  truncatedEnd?: boolean
}
export type TranscriptEntry = Extract<ConversationEntry, { kind: "input" }> | ConversationResponse

/** Turn states that mean the agent is still producing work for a Session. */
export const liveTurnStates: AgentTurn["state"][] = ["starting", "running", "cancelling"]

/** Tracks which pending inputs entered the conversation directly instead of queuing behind active work. */
export function createPromotedInputTracker() {
  const promotedIds = new Set<string>()
  const seenPending = new Set<string>()
  let busy = false
  return {
    promotedIds,
    seenPending,
    step(event: AgentEvent): void {
      if (event.kind === "input") {
        const input = event.payload as AgentInput
        if (input.state === "pending" && !seenPending.has(input.id)) {
          seenPending.add(input.id)
          if (!busy) { promotedIds.add(input.id); busy = true }
        } else if (input.state === "dispatching" || input.state === "delivered") {
          busy = true
        } else if ((input.state === "withdrawn" || input.state === "failed") && promotedIds.delete(input.id)) {
          busy = false
        }
      } else if (event.kind === "turn") {
        busy = liveTurnStates.includes((event.payload as AgentTurn).state)
      } else if (event.kind === "run") {
        const { state } = event.payload as AgentSnapshot["runs"][number]
        if (state === "stopped" || state === "interrupted") busy = false
        else if (state === "starting" && promotedIds.size > 0) busy = true
      } else if (event.kind === "command" && (event.payload as { method?: string } | null)?.method === "_deskfleet/session/stop") {
        busy = false
      }
    },
  }
}

export function promotedInputIdsFromEvents(
  events: readonly AgentEvent[],
  snapshot?: Pick<AgentSnapshot, "inputs" | "turns"> | null,
): Set<string> {
  const tracker = createPromotedInputTracker()
  for (const event of events) tracker.step(event)
  if (!tracker.seenPending.size && snapshot && !snapshot.turns.some(turn => liveTurnStates.includes(turn.state))) {
    const first = snapshot.inputs.find(input => input.state === "pending" && !input.error)
    if (first) tracker.promotedIds.add(first.id)
  }
  return tracker.promotedIds
}

/** Unconsumed pending inputs shown in the conversation instead of the backlog queue. */
export function promotedPendingInputs(
  snapshot: Pick<AgentSnapshot, "inputs" | "turns"> | null | undefined,
  events: readonly AgentEvent[] = [],
): AgentInput[] {
  if (!snapshot) return []
  const pending = snapshot.inputs.filter(input => input.state === "pending" && !input.error)
  if (!pending.length) return []
  const promotedIds = promotedInputIdsFromEvents(events, snapshot)
  return pending.filter(input => promotedIds.has(input.id))
}

/** The earliest unconsumed pending input shown in the conversation while no turn is active. */
export function promotedPendingInput(
  snapshot: Pick<AgentSnapshot, "inputs" | "turns"> | null | undefined,
  events: readonly AgentEvent[] = [],
): AgentInput | undefined {
  return promotedPendingInputs(snapshot, events)[0]
}

export type SessionActivity = "working" | "permission" | "question"

/** Projects the highest-priority live activity for a Session snapshot. */
export function snapshotIsWorking(snapshot: Partial<Pick<AgentSessionSummary, "turns" | "permissions" | "elicitations">> | null | undefined): SessionActivity | false {
  if (snapshot?.permissions?.some(permission => permission.state === "pending")) return "permission"
  if (snapshot?.elicitations?.some(elicitation => elicitation.state === "pending")) return "question"
  if (snapshot?.turns?.some(turn => liveTurnStates.includes(turn.state))) return "working"
  return false
}

function stepIsLive(step: ConversationStep): boolean {
  if (step.kind === "tool") {
    return step.tool.status === "pending" || step.tool.status === "in_progress"
      || step.permission?.state === "pending"
      || Object.values(step.tool.terminals ?? {}).some(terminal => terminal.status === "running")
  }
  if (step.kind === "elicitation") return step.elicitation.state === "pending"
  if (step.kind === "compaction") return step.compaction.status === "in_progress"
  if (step.kind === "subagent") {
    return step.session.state?.state === "running" || step.session.state?.state === "requires_action"
      || step.steps.some(stepIsLive)
  }
  return false
}

/** Groups projected entries into user messages and the agent responses that follow them. */
export function groupTranscript(
  entries: ConversationEntry[],
  snapshot: Pick<AgentSnapshot, "turns" | "session" | "runs"> | undefined,
  previous: readonly TranscriptEntry[] = [],
  options?: { previewing?: boolean; turns?: readonly ConversationTurn[]; hasLater?: boolean },
): TranscriptEntry[] {
  const turns = new Map((options?.turns ?? snapshot?.turns ?? []).map(turn => [turn.id, turn]))
  const transcript: TranscriptEntry[] = []
  const turnOf = (id: string | undefined, fallback?: ConversationTurn) => id ? turns.get(id) ?? fallback : fallback
  for (const entry of entries) {
    if (entry.kind === "input") { transcript.push(entry); continue }
    const turnId = entry.kind === "turn" ? entry.turn.id : entry.turnId
    const previous = transcript.at(-1)
    let response = previous?.kind === "response" && previous.turnId === turnId ? previous : undefined
    if (!response) {
      response = { id: `response-${entry.id}`, kind: "response", turnId, turn: turnOf(turnId, entry.kind === "turn" ? entry.turn : undefined), steps: [], live: false, last: false }
      transcript.push(response)
    }
    if (entry.kind !== "turn") response.steps.push(entry)
  }
  const lastResponse = new Map<string, ConversationResponse>()
  transcript.forEach((entry, index) => {
    if (entry.kind !== "response" || !entry.turn) return
    const before = transcript[index - 1]
    const after = transcript[index + 1]
    const sameTurn = (input: TranscriptEntry | undefined) => input?.kind === "input" && input.input.turnId === entry.turn!.id ? input.input : undefined
    entry.startedAt = sameTurn(before)?.actualDelivery === "steer" ? sameTurn(before)!.deliveredAt : entry.turn.startedAt
    entry.endedAt = sameTurn(after)?.deliveredAt ?? entry.turn.endedAt
    lastResponse.set(entry.turn.id, entry)
  })
  const runRunning = snapshot?.session.archiveState === "active" && snapshot.runs.at(-1)?.state === "running"
  const trailing = transcript.at(-1)
  // The snapshot can already show completion while the reader is still
  // paging through the tools that preceded the final answer.
  if (options?.hasLater && trailing?.kind === "response" && entries.at(-1)?.kind !== "turn") trailing.truncatedEnd = true
  for (const entry of transcript) {
    if (entry.kind !== "response") continue
    entry.last = !entry.turn || lastResponse.get(entry.turn.id) === entry
    entry.live = entry.turn
      ? entry.last && liveTurnStates.includes(entry.turn.state)
      : runRunning && entry === trailing && (!!options?.previewing || entry.steps.some(stepIsLive))
    if (entry.live) entry.endedAt = undefined
  }
  const retained = new Map(previous.map(entry => [entry.id, entry]))
  return transcript.map(entry => {
    if (entry.kind === "input") return entry
    const before = retained.get(entry.id)
    return before?.kind === "response" && before.turnId === entry.turnId && before.turn === entry.turn
      && before.startedAt === entry.startedAt && before.endedAt === entry.endedAt
      && before.live === entry.live && before.last === entry.last && before.truncatedEnd === entry.truncatedEnd
      && before.steps.length === entry.steps.length && before.steps.every((step, index) => step === entry.steps[index])
      ? before : entry
  })
}

export type ToolSummaryKind = "execute" | "edit" | "read" | "search" | "other"

/** Counts tool activity for a response summary; edits count distinct files when paths are known. */
export function summarizeTools(steps: ConversationStep[]): { kind: ToolSummaryKind; count: number }[] {
  const groups = new Map<ToolSummaryKind, Set<string>>()
  for (const step of steps) {
    if (step.kind !== "tool") continue
    const kind = step.tool.kind
    const group: ToolSummaryKind = kind === "execute" || kind === "read" || kind === "search" ? kind : kind === "edit" || kind === "delete" || kind === "move" ? "edit" : "other"
    const paths = group === "edit" ? [...step.tool.locations?.map(location => location.path) ?? [], ...step.tool.content?.flatMap(block => block.type === "diff" ? [block.path] : []) ?? []] : []
    const keys = groups.get(group) ?? new Set()
    for (const key of paths.length ? paths : [step.id]) keys.add(key)
    groups.set(group, keys)
  }
  return (["execute", "edit", "read", "search", "other"] as const).flatMap(kind => {
    const set = groups.get(kind)
    return set ? [{ kind, count: set.size }] : []
  })
}
