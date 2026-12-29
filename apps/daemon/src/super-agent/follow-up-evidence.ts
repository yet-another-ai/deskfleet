import { createHash } from "node:crypto"
import type { AgentEvent, AgentSnapshot, AgentTurn } from "@deskfleet/protocol/agent"
import { CentralRequestError, HttpError } from "@deskfleet/client/request-diagnostics"
import type { FollowUpPrRef, FollowUpSourceState } from "@deskfleet/protocol/super-agent-follow-up"
import { isSubagentNotification } from "@deskfleet/protocol/agent-session-scope"
import { activeTurn } from "./worker.ts"
import { extractAcpChunkMeta } from "./worker-projection.ts"

const MAX_CAPTURED_CHARS = 16_000
const DEFAULT_HISTORY_PAGE_SIZE = 500
const DEFAULT_HISTORY_MAX_PAGES = 200

/**
 * Classify a delegation authorization failure into transient outage (keep pending events & retry)
 * vs explicit revocation/denial (stay silent and do not retry).
 */
export function classifyAuthorizeError(error: unknown): "transient" | "revoked" {
  if (error instanceof HttpError) {
    if (error.status === 401 || error.status === 403) return "revoked"
    if (error.status >= 500 || error.status === 429 || error.status === 408) return "transient"
    if (error.code === "unauthorized" || error.code === "forbidden" || error.code === "invalid_credentials" || error.code === "machine_credential_rejected") return "revoked"
  }
  if (error instanceof CentralRequestError) {
    if (error.diagnostics.kind === "network" || error.diagnostics.kind === "timeout" || error.diagnostics.kind === "cancelled") return "transient"
    if (error.diagnostics.status === 401 || error.diagnostics.status === 403) return "revoked"
    if (error.diagnostics.status && (error.diagnostics.status >= 500 || error.diagnostics.status === 429 || error.diagnostics.status === 408)) return "transient"
    if (error.diagnostics.apiErrorCode === "unauthorized" || error.diagnostics.apiErrorCode === "forbidden" || error.diagnostics.apiErrorCode === "invalid_credentials") return "revoked"
  }
  const obj = error && typeof error === "object" ? error as { status?: unknown; code?: unknown } : undefined
  if (typeof obj?.status === "number") {
    if (obj.status === 401 || obj.status === 403) return "revoked"
    if (obj.status >= 500 || obj.status === 429 || obj.status === 408) return "transient"
  }
  const code = typeof obj?.code === "string" ? obj.code : ""
  if (/^(?:ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH|EPIPE|UND_ERR_)/u.test(code)) {
    return "transient"
  }
  const msg = error instanceof Error ? error.message : String(error ?? "")
  if (/\b(?:500|502|503|504|429|408)\b/u.test(msg)) return "transient"
  if (/(?:service unavailable|temporar|offline|timeout|timed out|network|socket|econn|enotfound|etimedout|connection refused|unavailable)/iu.test(msg)
    && !/(?:revoked|removed from team|not a member|forbidden|unauthorized|did not authorize)/iu.test(msg)) {
    return "transient"
  }
  if (/(?:revoked|removed from team|not a member|forbidden|unauthorized|did not authorize|no longer authorized|verified user delegation is required)/iu.test(msg)) {
    return "revoked"
  }
  return "transient"
}

/**
 * Distinguish a confirmed missing/deleted session (`not_found`) from a transient storage/database
 * error such as `SQLITE_BUSY` (`transient`) so temporary read failures defer & retry instead of
 * fabricating an empty or deleted report.
 */
export function classifyJournalReadError(error: unknown): "not_found" | "transient" {
  const obj = error && typeof error === "object" ? error as { code?: unknown } : undefined
  const code = typeof obj?.code === "string" ? obj.code : ""
  if (code === "ENOENT") return "not_found"
  if (/^(?:SQLITE_BUSY|SQLITE_LOCKED|EBUSY|EAGAIN|EIO)$/u.test(code)) return "transient"
  const msg = error instanceof Error ? error.message : String(error ?? "")
  if (/(?:SQLITE_BUSY|SQLITE_LOCKED|database is locked|database table is locked|temporar|timeout|timed out)/iu.test(msg)) {
    return "transient"
  }
  if (/(?:Agent Session was not found|Session was not found|Session does not exist|ENOENT)/iu.test(msg)) {
    return "not_found"
  }
  return "transient"
}

export type TurnOutputSource = "final_answer" | "untagged_tail" | "untagged" | "milestone" | "commentary" | "ack" | "none"

export interface TurnToolActivity {
  title: string
  status: string
}

export interface TurnOutputReadResult {
  text: string
  complete: boolean
  startAfterSeq: string
  lastReadSeq: string
  pagesRead: number
  outputSource?: TurnOutputSource
  outputTruncated?: boolean
  /** Latest non-final progress text (milestone, commentary, ack, or pre-boundary text) for live/incomplete inspection. */
  progressText?: string
  /** Recent tool calls observed inside this exact turn (bounded, preserving latest status per tool call). */
  recentTools?: TurnToolActivity[]
}

class CapturedText {
  text = ""
  truncated = false
  messageId?: string

  append(chunk: string): void {
    this.text += chunk
    if (this.text.length > MAX_CAPTURED_CHARS * 2) {
      this.text = this.text.slice(-MAX_CAPTURED_CHARS)
      this.truncated = true
    }
  }
}

function appendSegment(segments: CapturedText[], messageId: string | undefined, chunk: string): void {
  let segment = segments.at(-1)
  if (!segment || segment.messageId !== messageId) {
    segment = new CapturedText()
    segment.messageId = messageId
    segments.push(segment)
  }
  segment.append(chunk)
}

function joinedText(segments: CapturedText[]): string {
  return segments.map(segment => segment.text.trim()).filter(Boolean).join("\n\n")
}

/** Collect visible output from one turn independently of how the journal batches its events. */
class TurnOutput {
  readonly final: CapturedText[] = []
  readonly milestones: CapturedText[] = []
  readonly commentary = new CapturedText()
  readonly ack = new CapturedText()
  readonly untagged = new CapturedText()
  readonly tools = new Map<string, TurnToolActivity>()
  // Once a tool, request or progress message appears, only subsequent untagged text can conclude the turn.
  tail?: CapturedText

  accept(event: AgentEvent, providerSessionId?: string): void {
    if (event.kind === "permission" || event.kind === "elicitation") {
      this.tail = new CapturedText()
      return
    }
    if (event.kind !== "acp" || !("update" in event.payload)) return
    if (providerSessionId && event.payload.sessionId !== providerSessionId) return
    if (isSubagentNotification(event.payload)) return

    const update = event.payload.update
    if (update.sessionUpdate === "agent_message_chunk" && update.content.type === "text") {
      const chunk = update.content.text
      const tag = extractAcpChunkMeta(update)
      if (tag.phase === "final_answer" || tag.purpose === "final_answer") {
        appendSegment(this.final, tag.messageId, chunk)
        return
      }
      if (tag.purpose === "ack") this.ack.append(chunk)
      else if (tag.phase === "commentary" || tag.purpose === "activity") this.commentary.append(chunk)
      else if (tag.purpose === "milestone") appendSegment(this.milestones, tag.messageId, chunk)
      else {
        this.untagged.append(chunk)
        this.tail?.append(chunk)
        return
      }
    } else if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") {
      const key = update.toolCallId?.trim() || `tool-${this.tools.size + 1}`
      const existing = this.tools.get(key)
      this.tools.set(key, {
        title: update.title?.trim().slice(0, 160) || existing?.title || "Tool execution",
        status: update.status?.trim() || existing?.status || "in_progress",
      })
    } else if (update.sessionUpdate !== "plan") {
      return
    }
    this.tail = new CapturedText()
  }

  result(complete: boolean, startAfterSeq: string, lastReadSeq: string, pagesRead: number): TurnOutputReadResult {
    const milestone = joinedText(this.milestones)
    const untagged = this.untagged.text.trim()
    const commentary = this.commentary.text.trim()
    const progress = commentary || (this.tail ? untagged : "")
    const ack = this.ack.text.trim()
    const progressText = (milestone || progress || ack || untagged).slice(-2000)
    const recentTools = [...this.tools.values()].slice(-8)
    const select = (outputSource: TurnOutputSource, text: string, truncated: boolean): TurnOutputReadResult => ({
      text: text.slice(-MAX_CAPTURED_CHARS),
      complete, startAfterSeq, lastReadSeq, pagesRead, outputSource,
      ...(truncated || text.length > MAX_CAPTURED_CHARS ? { outputTruncated: true } : {}),
      ...(progressText ? { progressText } : {}),
      ...(recentTools.length ? { recentTools } : {}),
    })

    const final = joinedText(this.final)
    if (final) return select("final_answer", final, this.final.some(segment => segment.truncated))
    if (this.tail) {
      const tail = this.tail.text.trim()
      if (tail) return select("untagged_tail", tail, this.tail.truncated)
    } else if (untagged) {
      return select("untagged", untagged, this.untagged.truncated)
    }
    if (milestone) return select("milestone", milestone, this.milestones.some(segment => segment.truncated))
    if (progress) return select("commentary", progress, commentary ? this.commentary.truncated : this.untagged.truncated)
    if (ack) return select("ack", ack, this.ack.truncated)
    return select("none", "", false)
  }
}

/**
 * Page through the session journal starting from the turn's earliest known input sequence
 * until the turn's terminal event or the snapshot horizon is reached.
 * Extracts explicit `final_answer` segments separately from preceding `commentary`/`activity`
 * process logs so long commentary can never push out or pollute the official final conclusion.
 * Distinguishes an incomplete/truncated read (`complete: false`) from a turn that genuinely
 * produced empty assistant text (`complete: true, text: ""`).
 */
export async function readTurnAssistantOutput(
  journal: { history(sessionId: string, afterSeq: string, limit?: number): Promise<AgentEvent[]> },
  snapshot: AgentSnapshot,
  turnId: string,
  options: { pageSize?: number; maxPages?: number; requireTerminal?: boolean } = {},
): Promise<TurnOutputReadResult> {
  const turn = snapshot.turns.find(item => item.id === turnId)
  const relatedInputs = snapshot.inputs.filter(input => input.id === turn?.initialInputId || input.turnId === turnId)
  let minAccepted: bigint | undefined
  for (const input of relatedInputs) {
    if (!/^\d+$/u.test(input.acceptedSeq)) continue
    const seq = BigInt(input.acceptedSeq)
    if (minAccepted === undefined || seq < minAccepted) minAccepted = seq
  }
  const startAfterSeq = minAccepted !== undefined && minAccepted > 0n ? String(minAccepted - 1n) : "0"
  const throughSeq = /^\d+$/u.test(snapshot.session.lastEventSeq) ? BigInt(snapshot.session.lastEventSeq) : undefined
  const pageSize = Math.max(1, options.pageSize ?? DEFAULT_HISTORY_PAGE_SIZE)
  const maxPages = Math.max(1, options.maxPages ?? DEFAULT_HISTORY_MAX_PAGES)
  const providerSessionId = snapshot.session.providerSessionId

  let cursor = startAfterSeq
  let pagesRead = 0
  let reachedTerminal = false
  let reachedEnd = false

  const output = new TurnOutput()
  const selectBest = (complete: boolean) => output.result(complete, startAfterSeq, cursor, pagesRead)

  while (pagesRead < maxPages) {
    if (throughSeq !== undefined && BigInt(cursor) >= throughSeq) {
      reachedEnd = true
      break
    }
    const page = await journal.history(snapshot.session.id, cursor, pageSize)
    pagesRead += 1
    if (!page.length) {
      reachedEnd = true
      break
    }
    const lastPageSeq = BigInt(page.at(-1)!.seq)
    if (lastPageSeq <= BigInt(cursor)) {
      return selectBest(false)
    }
    for (const event of page) {
      const eventSeq = BigInt(event.seq)
      if (throughSeq !== undefined && eventSeq > throughSeq) {
        reachedEnd = true
        break
      }
      if (event.turnId === turnId) output.accept(event, providerSessionId)
      if (event.kind === "turn") {
        const payload = event.payload as AgentTurn
        if (payload.id === turnId && !activeTurn(payload)) {
          reachedTerminal = true
          if (options.requireTerminal) {
            cursor = event.seq
            return selectBest(true)
          }
        }
      }
    }
    cursor = page.at(-1)!.seq
    if (reachedTerminal || (throughSeq !== undefined && lastPageSeq >= throughSeq)) {
      reachedEnd = true
      break
    }
  }

  return selectBest(reachedTerminal || (!options.requireTerminal && reachedEnd))
}

interface ControlEventsReadResult {
  events: AgentEvent[]
  lastSeq: string
  complete: boolean
}

/**
 * Page through session journal events from `fromSeq` to `throughSeq`, retaining only
 * non-streaming control/lifecycle events so long turns with >200 text chunks never drop
 * terminal turn or permission/elicitation transitions.
 */
export async function readSessionControlEvents(
  journal: { history(sessionId: string, afterSeq: string, limit?: number): Promise<AgentEvent[]> },
  sessionId: string,
  fromSeq: string,
  throughSeq: string,
  options: { pageSize?: number; maxPages?: number } = {},
): Promise<ControlEventsReadResult> {
  const target = BigInt(throughSeq)
  const pageSize = Math.max(1, options.pageSize ?? DEFAULT_HISTORY_PAGE_SIZE)
  const maxPages = Math.max(1, options.maxPages ?? DEFAULT_HISTORY_MAX_PAGES)
  const events: AgentEvent[] = []
  let cursor = fromSeq
  let pagesRead = 0

  while (BigInt(cursor) < target && pagesRead < maxPages) {
    const page = await journal.history(sessionId, cursor, pageSize)
    pagesRead += 1
    if (!page.length) break
    let advanced = cursor
    let hitTarget = false
    for (const event of page) {
      const seq = BigInt(event.seq)
      if (seq > target) { hitTarget = true; break }
      advanced = event.seq
      if (event.kind !== "acp" && event.kind !== "command") events.push(event)
    }
    if (BigInt(advanced) <= BigInt(cursor)) break
    cursor = advanced
    if (hitTarget) break
  }

  return {
    events,
    lastSeq: cursor,
    complete: BigInt(cursor) >= target,
  }
}

type TurnOwnershipKind = "owned_by_user" | "other_user" | "mixed_shared" | "missing_author"

interface TurnOwnership {
  kind: TurnOwnershipKind
  readable: boolean
  inputIds: string[]
}

/**
 * Determine whether a turn's output boundary is provably owned by one verified user.
 * Shared turns with multiple authors or legacy turns without verified authors stay restricted.
 */
export function inspectTurnOwnership(snapshot: AgentSnapshot, turnId: string | undefined, userId: string): TurnOwnership {
  if (!turnId) return { kind: "missing_author", readable: false, inputIds: [] }
  const turn = snapshot.turns.find(item => item.id === turnId)
  const related = snapshot.inputs.filter(input =>
    input.id === turn?.initialInputId
    || input.turnId === turnId
    || (input.state === "dispatching" && input.requestedDelivery === "steer" && input.requestedTurnId === turnId))
  if (!related.length) return { kind: "missing_author", readable: false, inputIds: [] }
  const inputIds = related.map(input => input.id)
  const authors = new Set<string>()
  let missingAuthor = false
  for (const input of related) {
    if (input.author.kind !== "user" || !input.author.userId) {
      missingAuthor = true
      continue
    }
    authors.add(input.author.userId)
  }
  if (missingAuthor) return { kind: "missing_author", readable: false, inputIds }
  if (authors.size === 1 && authors.has(userId)) {
    return { kind: "owned_by_user", readable: true, inputIds }
  }
  if (authors.has(userId)) return { kind: "mixed_shared", readable: false, inputIds }
  return { kind: "other_user", readable: false, inputIds }
}


const PR_URL_RE = /https?:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/pull\/(\d+)/giu
const PR_QUALIFIED_RE = /\b([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)#(\d+)\b/gu
const COMMIT_SHA_RE = /\b[0-9a-f]{7,40}\b/gu

/**
 * Extract only verifiable repo-qualified PR references (`owner/repo#N` or full GitHub PR URL).
 * Bare `#123` or PR titles are never treated as cross-Worker proof.
 */
export function extractVerifiedPrRefs(text: string, objective?: string): FollowUpPrRef[] {
  const seen = new Map<string, FollowUpPrRef>()
  for (const match of text.matchAll(PR_URL_RE)) {
    const owner = match[1]!.toLowerCase()
    const repo = match[2]!.toLowerCase()
    const number = Number(match[3])
    if (!Number.isSafeInteger(number) || number <= 0) continue
    const key = `${owner}/${repo}#${number}`
    seen.set(key, { owner, repo, number, url: match[0], ...(objective ? { objective } : {}) })
  }
  for (const match of text.matchAll(PR_QUALIFIED_RE)) {
    const owner = match[1]!.toLowerCase()
    const repo = match[2]!.toLowerCase()
    const number = Number(match[3])
    if (!Number.isSafeInteger(number) || number <= 0) continue
    const key = `${owner}/${repo}#${number}`
    if (!seen.has(key)) seen.set(key, { owner, repo, number, url: `https://github.com/${owner}/${repo}/pull/${number}`, ...(objective ? { objective } : {}) })
  }
  return [...seen.values()]
}

export function extractCommitShas(text: string): string[] {
  const shas = new Set<string>()
  for (const match of text.matchAll(COMMIT_SHA_RE)) {
    const value = match[0]
    if (/[a-f]/u.test(value) && /\d/u.test(value)) shas.add(value)
  }
  return [...shas].slice(0, 12)
}

export interface CrossWorkerCandidate {
  sessionId: string
  workspaceId: string
  ownerUserId: string
  title: string
  objective: string
  prRefs: FollowUpPrRef[]
  summary: string
  updatedAt: string
}

export interface CrossWorkerMatch {
  sessionId: string
  title: string
  prRef: FollowUpPrRef
  summary: string
  compatibleObjective: boolean
}

const objectiveTokens = (text: string) =>
  new Set((text.toLocaleLowerCase().match(/[\p{L}\p{N}_-]{2,}/gu) ?? []).filter(word => !["pr", "pull", "request", "the", "and", "for", "with", "this", "that", "fix", "check", "update", "worker"].includes(word)))

/**
 * Determine whether two Workers touching the same verified PR share the same deliverable/objective.
 * Distinct tasks on the same PR (e.g. docs vs flaky test) keep separate references and are not merged.
 */
function objectivesCompatible(a: string, b: string): boolean {
  const left = a.trim().toLocaleLowerCase()
  const right = b.trim().toLocaleLowerCase()
  if (!left || !right) return true
  if (left === right || left.includes(right) || right.includes(left)) return true
  const tokensA = objectiveTokens(left)
  const tokensB = objectiveTokens(right)
  if (!tokensA.size || !tokensB.size) return false
  let overlap = 0
  for (const token of tokensA) if (tokensB.has(token)) overlap++
  const denom = Math.min(tokensA.size, tokensB.size)
  return overlap / denom >= 0.4
}

/**
 * Match verifiable cross-Worker evidence strictly inside the same workspace & verified owner.
 * Never merges across different repositories, different workspaces sharing a folder, or conflicting objectives.
 */
export function matchCrossWorkerEvidence(params: {
  candidates: readonly CrossWorkerCandidate[]
  targetSessionId: string
  targetWorkspaceId: string
  ownerUserId: string
  targetPrRefs: readonly FollowUpPrRef[]
  targetObjective: string
}): { compatible: CrossWorkerMatch[]; relatedSeparate: CrossWorkerMatch[] } {
  const targetKeys = new Map(params.targetPrRefs.map(ref => [`${ref.owner.toLowerCase()}/${ref.repo.toLowerCase()}#${ref.number}`, ref]))
  const compatible: CrossWorkerMatch[] = []
  const relatedSeparate: CrossWorkerMatch[] = []
  if (!targetKeys.size) return { compatible, relatedSeparate }
  for (const candidate of params.candidates) {
    if (candidate.sessionId === params.targetSessionId) continue
    if (candidate.workspaceId !== params.targetWorkspaceId) continue
    if (candidate.ownerUserId !== params.ownerUserId) continue
    if (!candidate.summary.trim()) continue
    for (const ref of candidate.prRefs) {
      const key = `${ref.owner.toLowerCase()}/${ref.repo.toLowerCase()}#${ref.number}`
      if (!targetKeys.has(key)) continue
      const match: CrossWorkerMatch = {
        sessionId: candidate.sessionId,
        title: candidate.title,
        prRef: ref,
        summary: candidate.summary,
        compatibleObjective: objectivesCompatible(params.targetObjective, candidate.objective || ref.objective || ""),
      }
      if (match.compatibleObjective) compatible.push(match)
      else relatedSeparate.push(match)
      break
    }
  }
  return { compatible, relatedSeparate }
}

/** Normalize transient IDs/timestamps/line numbers so repeated identical errors map to one issue key. */
function normalizeErrorFingerprint(error: string): string {
  const normalized = error
    .toLocaleLowerCase()
    .replace(/\b[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}\b/gu, "<uuid>")
    .replace(/\d{4}-\d{2}-\d{2}t\d{2}:\d{2}:\d{2}(?:\.\d+)?z?/giu, "<ts>")
    .replace(/\b\d+\b/gu, "<n>")
    .replace(/\s+/gu, " ")
    .trim()
  return createHash("sha256").update(normalized).digest("hex").slice(0, 16)
}

interface ProgressEvaluation {
  state: "attention" | "progressing" | "idle" | "repeated_failure" | "stalled"
  issueKey?: string
  repeatCount?: number
  error?: string
  shouldRecheckOnly?: boolean
}

/**
 * Evaluate Worker health from journal evidence rather than elapsed time alone:
 * - Active pending permissions/elicitations surface immediately.
 * - Any new journal event means real progress (long builds never false-alarm).
 * - Repeated identical failures collapse onto one stable issueKey.
 * - Pure elapsed time without progress triggers at most one quiet recheck before alerting.
 */
export function evaluateWorkerProgress(
  snapshot: AgentSnapshot,
  sourceState: FollowUpSourceState,
  workspaceId: string,
  sourceId: string,
  nowMs = Date.now(),
  stallThresholdMs = 10 * 60_000,
): ProgressEvaluation {
  const pendingReq = snapshot.permissions.some(p => p.state === "pending") || snapshot.elicitations.some(e => e.state === "pending")
  if (pendingReq) return { state: "attention" }

  const lastTurn = snapshot.turns.at(-1)
  const isRunning = snapshot.turns.some(activeTurn)
  const hasPendingInput = snapshot.inputs.some(input => input.state === "pending" || input.state === "dispatching")

  if (isRunning || hasPendingInput) {
    if (snapshot.session.lastEventSeq !== sourceState.lastProgressSeq) {
      return { state: "progressing" }
    }
    const lastAt = sourceState.lastProgressAt ? Date.parse(sourceState.lastProgressAt) : nowMs
    if (Number.isFinite(lastAt) && nowMs - lastAt >= stallThresholdMs) {
      return {
        state: "stalled",
        issueKey: `stall:${workspaceId}:${sourceId}`,
        shouldRecheckOnly: !sourceState.lastErrorKey || sourceState.lastErrorKey !== `stall:${workspaceId}:${sourceId}`,
      }
    }
    return { state: "progressing" }
  }

  const failedTurn = lastTurn && (lastTurn.state === "failed" || lastTurn.state === "interrupted") ? lastTurn : undefined
  const failedRun = snapshot.runs.at(-1)
  const error = failedTurn?.error ?? (failedRun && (failedRun.state === "failed" || failedRun.state === "interrupted") ? failedRun.error : undefined)
  if (failedTurn || (failedRun && (failedRun.state === "failed" || failedRun.state === "interrupted"))) {
    const fingerprint = normalizeErrorFingerprint(error || failedTurn?.state || failedRun?.state || "failed")
    const issueKey = `err:${workspaceId}:${sourceId}:${fingerprint}`
    const repeatCount = sourceState.lastErrorKey === issueKey ? (sourceState.lastErrorCount ?? 1) + 1 : 1
    return { state: "repeated_failure", issueKey, repeatCount, error: error || "Worker execution failed" }
  }
  return { state: "idle" }
}
