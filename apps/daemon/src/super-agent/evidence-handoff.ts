import type { SuperEvidenceRequest } from "./evidence.ts"
export { selectReadOnlyMode } from "../agent/session-configuration.ts"

export const MAX_EVIDENCE_ROUNDS = 5
export const MAX_EVIDENCE_ITEMS = 12
export const HANDOFF_EVIDENCE_MAX_TOTAL_CHARS = 6_000
export const HANDOFF_EVIDENCE_MAX_ITEM_CHARS = 400

export const READ_ONLY_INVESTIGATION_BOUNDARY =
  "Authorization: Read-only investigation only. Inspect, trace, and report findings; do not modify files, run mutating commands, commit, push, install, or publish without explicit human approval."

export interface SuperEvidenceEntry {
  request: SuperEvidenceRequest
  result: string
}

export interface SuperEvidenceBudget {
  roundsUsed: number
  maxRounds: number
  remainingRounds: number
  itemsUsed: number
  maxItems: number
  remainingItems: number
  exhausted: boolean
}

export function computeEvidenceBudget(roundsUsed: number, itemsUsed: number): SuperEvidenceBudget {
  const rawRemainingItems = Math.max(0, MAX_EVIDENCE_ITEMS - itemsUsed)
  const remainingRounds = rawRemainingItems === 0 ? 0 : Math.max(0, MAX_EVIDENCE_ROUNDS - roundsUsed)
  const remainingItems = remainingRounds === 0 ? 0 : rawRemainingItems
  return {
    roundsUsed,
    maxRounds: MAX_EVIDENCE_ROUNDS,
    remainingRounds,
    itemsUsed,
    maxItems: MAX_EVIDENCE_ITEMS,
    remainingItems,
    exhausted: remainingRounds === 0 || remainingItems === 0,
  }
}

function normalizeWhitespace(raw: string): string {
  return raw
    .replace(/\r\n?/gu, "\n")
    .split("\n")
    .map(line => line.trimEnd())
    .filter((line, index, all) => line.length > 0 || (index > 0 && all[index - 1]!.length > 0))
    .join("\n")
    .trim()
}

function clipExcerpt(raw: string, maxChars: number): string {
  const clean = normalizeWhitespace(raw)
  if (clean.length <= maxChars) return clean
  if (maxChars <= 24) return `${clean.slice(0, Math.max(0, maxChars - 1))}…`
  const marker = "\n…\n"
  const budget = maxChars - marker.length
  const head = Math.max(1, Math.ceil(budget * 0.65))
  const tail = Math.max(0, budget - head)
  if (tail < 32) return `${clean.slice(0, maxChars - 1).trimEnd()}…`
  return `${clean.slice(0, head).trimEnd()}${marker}${clean.slice(-tail).trimStart()}`
}

function formatEvidenceHeader(request: SuperEvidenceRequest): string {
  switch (request.kind) {
    case "read":
      return `[read ${request.path ?? "."}${request.line ? `:${request.line}` : ""}]`
    case "search":
      return `[search "${request.query ?? ""}" in ${request.path ?? "."}]`
    case "list":
      return `[list ${request.path ?? "."}]`
    case "report":
      return `[report ${request.messageId}@${request.offset ?? 0}]`
    case "ticket":
      return `[ticket ${request.ticketId}]`
    case "history":
      return `[history ${request.sessionId}${request.afterSeq ? `@${request.afterSeq}` : ""}]`
    case "schedule":
      return `[schedule ${request.scheduleId}]`
    case "scheduleRuns":
      return `[scheduleRuns ${request.scheduleId}${request.runId ? `:${request.runId}` : ""}]`
    case "gitBranches":
      return `[gitBranches workspace:${request.workspaceId}]`
    case "gitStatus":
      return `[gitStatus session:${request.sessionId}${request.mode ? `:${request.mode}` : ""}]`
  }
}

function extractEvidenceBody(request: SuperEvidenceRequest, result: string): string {
  let parsed: unknown
  try {
    parsed = JSON.parse(result)
  } catch {
    return result
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return result
  const obj = parsed as Record<string, unknown>

  if (request.kind === "report" && typeof obj.text === "string") return obj.text
  if (request.kind === "read" && typeof obj.text === "string") {
    const linePrefix = typeof obj.firstLine === "number" ? `L${obj.firstLine}: ` : ""
    return `${linePrefix}${obj.text}`
  }
  if ((request.kind === "search" || request.kind === "list") && Array.isArray(obj.entries)) {
    const entries = obj.entries.filter((item): item is string => typeof item === "string")
    const sep = request.kind === "list" ? ", " : "\n"
    return entries.length ? entries.join(sep) + (obj.limited ? " (limited)" : "") : "(no matches)"
  }
  if (request.kind === "ticket") {
    const parts = [
      typeof obj.title === "string" && `title=${obj.title}`,
      typeof obj.status === "string" && `status=${obj.status}`,
      obj.readOnly === true && "readOnly=true",
      typeof obj.sessionId === "string" && `session=${obj.sessionId}`,
      typeof obj.scope === "string" && `scope=${obj.scope}`,
      typeof obj.latestAcceptance === "string" && `acceptance=${obj.latestAcceptance}`,
      typeof obj.summary === "string" && obj.summary.trim() && `summary=${obj.summary}`,
    ].filter(Boolean)
    if (parts.length) return parts.join(" | ")
  }
  if (request.kind === "history" && Array.isArray(obj.messages)) {
    const rows = obj.messages
      .filter((item): item is { role?: string; text?: string; seq?: string } => !!item && typeof item === "object")
      .map(row => `${row.role ?? "msg"}${row.seq ? `#${row.seq}` : ""}: ${String(row.text ?? "").replace(/\s+/gu, " ").trim()}`)
      .filter(Boolean)
    if (rows.length) {
      // Keep the most recent turns when history is long so conclusions and reasons survive compression.
      return rows.slice(-6).join("\n")
    }
    return "(empty history)"
  }
  if (request.kind === "scheduleRuns" && Array.isArray(obj.runs)) {
    const runs = obj.runs
      .filter((item): item is Record<string, unknown> => !!item && typeof item === "object")
      .map(run => [
        typeof run.runId === "string" && `run=${run.runId}`,
        typeof run.evidenceStatus === "string" && `status=${run.evidenceStatus}`,
        typeof run.summary === "string" && run.summary.trim(),
        typeof run.error === "string" && `error=${run.error}`,
      ].filter(Boolean).join(" "))
      .filter(Boolean)
    if (runs.length) return runs.join("\n")
  }
  if (request.kind === "schedule") {
    const parts = [
      typeof obj.title === "string" && `title=${obj.title}`,
      typeof obj.enabled === "boolean" && `enabled=${obj.enabled}`,
      typeof obj.lastRunState === "string" && `lastRun=${obj.lastRunState}`,
    ].filter(Boolean)
    if (parts.length) return parts.join(" | ")
  }
  return result
}

/**
 * Format foreground read-only evidence into a bounded handoff summary for a Worker
 * (default: <= 6,000 chars total, <= 400 chars per item body), keeping file coordinates,
 * identifiers, and key excerpts intact.
 */
export function formatEvidenceHandoffSummary(
  entries: readonly SuperEvidenceEntry[],
  options: { maxTotalChars?: number; maxItemChars?: number } = {},
): string {
  if (!entries.length) return ""
  const maxTotalChars = Math.max(200, options.maxTotalChars ?? HANDOFF_EVIDENCE_MAX_TOTAL_CHARS)
  const maxItemChars = Math.max(60, options.maxItemChars ?? HANDOFF_EVIDENCE_MAX_ITEM_CHARS)

  const buildBlocks = (perItemChars: number) => entries.map((entry, index) => {
    const header = `${index + 1}. ${formatEvidenceHeader(entry.request)}`
    const body = clipExcerpt(extractEvidenceBody(entry.request, entry.result), perItemChars)
    return `${header}\n${body}`
  })

  let blocks = buildBlocks(maxItemChars)
  let joined = blocks.join("\n\n")
  if (joined.length <= maxTotalChars) return joined

  // If many items with long headers exceed total budget, tighten each item's body budget proportionally
  // so every collected item retains its header and key clues.
  const headerOverhead = entries.reduce((sum, entry, index) => sum + `${index + 1}. ${formatEvidenceHeader(entry.request)}\n`.length + 2, 0)
  const availableForBodies = maxTotalChars - headerOverhead
  if (availableForBodies >= entries.length * 60) {
    const tightened = Math.min(maxItemChars, Math.floor(availableForBodies / entries.length))
    blocks = buildBlocks(tightened)
    joined = blocks.join("\n\n")
    if (joined.length <= maxTotalChars) return joined
  }

  // Final hard bound: keep as many complete items as fit and note any omitted tail count.
  const kept: string[] = []
  let used = 0
  for (let i = 0; i < blocks.length; i++) {
    const block = blocks[i]!
    const omitted = blocks.length - i
    const suffix = `\n\n(${omitted} more evidence items omitted due to handoff budget)`
    const extra = (kept.length ? 2 : 0) + block.length
    if (used + extra + (i + 1 < blocks.length ? suffix.length : 0) > maxTotalChars) {
      if (kept.length) {
        const tailNote = `\n\n(${omitted} more evidence items omitted due to handoff budget)`
        if (used + tailNote.length <= maxTotalChars) kept.push(tailNote.trimStart())
      } else {
        kept.push(clipExcerpt(block, maxTotalChars))
      }
      break
    }
    kept.push(block)
    used += extra
  }
  return kept.join("\n\n").slice(0, maxTotalChars)
}
