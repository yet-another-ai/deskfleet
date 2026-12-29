import type { AgentEvent, AgentInput, AgentSnapshot } from "@deskfleet/protocol/agent"
import { groupTranscript, projectConversation, readableValue, type ConversationStep, type TranscriptEntry } from "./agent-conversation.ts"
import { isRemoteMcpTool } from "./remote-mcp-tool.ts"
import { mainThreadBudgetMs, yieldToMain } from "./yield-to-main.ts"

export interface SessionSearchOptions { caseSensitive: boolean; wholeWord: boolean; regex: boolean }
export interface SessionSearchMatch {
  index: number; rowId: string; entryId: string; occurrenceInEntry: number; disclosureKey?: string; text?: string
  /** A durable location for a match in a page that may no longer be resident. */
  seq?: string; ratio?: number
}
export interface SessionSearchHistory {
  snapshot: AgentSnapshot
  /** Undefined while the reader is inspecting an older history window. */
  tail?: readonly AgentEvent[]
  scan(visit: (events: AgentEvent[]) => boolean, active: () => boolean): Promise<void>
}
export interface SessionSearchResult { matches: SessionSearchMatch[]; invalidRegex: boolean; capped: boolean }
export interface SessionSearchMarker { position: number; active: boolean; matchIndex: number }
export type CompiledSessionSearch = { regex: RegExp; invalid: false } | { regex: null; invalid: true } | null

export const MAX_SESSION_SEARCH_MATCHES = 10_000
export const SESSION_SEARCH_MARKER_BUCKETS = 100
export const SESSION_SEARCH_HIGHLIGHT_ALL = "session-search-results"
export const SESSION_SEARCH_HIGHLIGHT_ACTIVE = "session-search-active"

export function sessionSearchHighlightNames(scope?: string): { all: string; active: string } {
  if (!scope) return { all: SESSION_SEARCH_HIGHLIGHT_ALL, active: SESSION_SEARCH_HIGHLIGHT_ACTIVE }
  const suffix = scope.replace(/[^a-zA-Z0-9_-]/gu, "_")
  return { all: `${SESSION_SEARCH_HIGHLIGHT_ALL}--${suffix}`, active: `${SESSION_SEARCH_HIGHLIGHT_ACTIVE}--${suffix}` }
}

function ensureScopedHighlightStyles(all: string, active: string): void {
  if (typeof document === "undefined" || all === SESSION_SEARCH_HIGHLIGHT_ALL) return
  const id = `deskfleet-${all}`
  if (document.getElementById(id)) return
  const style = document.createElement("style")
  style.id = id
  style.textContent = `::highlight(${all}){background-color:var(--ui-search-match-bg,#fde68a);color:var(--ui-search-match-text,#1b1f2b)}::highlight(${active}){background-color:var(--ui-search-active-bg,#4a5bd4);color:var(--ui-search-active-text,#ffffff);text-decoration:underline}`
  document.head.append(style)
}

const INPUT_ROW_HEIGHT_ESTIMATE = 80
const RESPONSE_ROW_HEIGHT_ESTIMATE = 384

const REGEX_META = /[.*+?^${}()|[\]\\]/g
const WORD_CHAR = /[\p{L}\p{N}_]/u
const hasCustomHighlights = () => typeof CSS !== "undefined" && "highlights" in CSS && typeof Highlight !== "undefined"

export function isWholeWordMatch(text: string, start: number, end: number): boolean {
  if (start >= end) return false
  const first = [...text.slice(start, start + 2)][0] ?? ""
  const last = [...text.slice(Math.max(0, end - 2), end)].at(-1) ?? ""
  const before = [...text.slice(Math.max(0, start - 2), start)].at(-1) ?? ""
  const after = [...text.slice(end, end + 2)][0] ?? ""
  return !(WORD_CHAR.test(first) && WORD_CHAR.test(before)) && !(WORD_CHAR.test(last) && WORD_CHAR.test(after))
}

export function compileSessionSearch(query: string, options: SessionSearchOptions): CompiledSessionSearch {
  if (!query) return null
  try { return { regex: new RegExp(options.regex ? query : query.replace(REGEX_META, "\\$&"), options.caseSensitive ? "g" : "gi"), invalid: false } }
  catch { return { regex: null, invalid: true } }
}

function* iterateMatches(text: string, regex: RegExp, wholeWord: boolean): Generator<{ start: number; end: number; text: string }> {
  const matcher = new RegExp(regex.source, regex.flags)
  for (let hit = matcher.exec(text); hit !== null; hit = matcher.exec(text)) {
    if (!hit[0]) { matcher.lastIndex += 1; continue }
    const start = hit.index, end = start + hit[0].length
    if (!wholeWord || isWholeWordMatch(text, start, end)) yield { start, end, text: hit[0] }
  }
}

function visitEntryChunks(entry: TranscriptEntry, visit: (entryId: string, text: string, disclosureKey?: string) => void): void {
  const push = (entryId: string, text?: string | null, disclosureKey?: string) => { if (text) visit(entryId, text, disclosureKey) }
  const pushBlocks = (blocks: AgentInput["content"] | null | undefined, entryId: string, base?: string, parentKey?: string) => {
    blocks?.forEach((block, i) => {
      if (block.type === "text") push(entryId, block.text, parentKey)
      else if (block.type === "resource" && "text" in block.resource) push(entryId, block.resource.text, parentKey ?? (base ? `pasted:${base}:${i}` : undefined))
      else if (block.type === "resource_link") push(entryId, [block.name, block.uri].filter(Boolean).join(" "), parentKey)
    })
  }
  const pushStep = (step: ConversationStep) => {
    switch (step.kind) {
      case "message": pushBlocks(step.content, step.id, step.id); return
      case "tool": {
        const key = isRemoteMcpTool(step.tool) ? `remote:${step.id}` : undefined
        push(step.id, step.tool.title)
        if (step.tool.locations?.length) push(step.id, step.tool.locations.map(l => l.line ? `${l.path}:${l.line}` : l.path).join("\n"), key)
        if (step.tool.rawInput != null) push(step.id, readableValue(step.tool.rawInput), key)
        if (step.tool.content?.length) {
          step.tool.content.forEach((b, i) => {
            if (b.type === "content") pushBlocks([b.content], step.id, `${step.id}:${i}`, key)
            else if (b.type === "diff") push(step.id, [b.path, b.oldText, b.newText].filter(Boolean).join("\n"), key)
            else if (b.type === "terminal") push(step.id, step.tool.terminals?.[b.terminalId]?.output, key)
            else push(step.id, readableValue(b), key)
          })
        } else if (step.tool.rawOutput != null) push(step.id, readableValue(step.tool.rawOutput), key)
        return
      }
      case "plan": for (const item of step.entries) push(step.id, item.content); return
      case "structured_plan":
        if (step.plan.type === "items") for (const item of step.plan.entries) push(step.id, item.content)
        else if (step.plan.type === "markdown") push(step.id, step.plan.content)
        return
      case "compaction": pushBlocks(step.compaction.summary, step.id, step.id); push(step.id, step.compaction.error); return
      case "session_message": pushBlocks(step.message.content, step.id, step.id); return
      case "subagent": {
        push(step.id, step.session.title); push(step.id, step.session.description)
        const err = step.session.state && "error" in step.session.state ? step.session.state.error : undefined
        if (err && typeof err === "object" && "message" in err && typeof err.message === "string") push(step.id, err.message)
        for (const child of step.steps) pushStep(child)
        return
      }
      case "elicitation": push(step.id, step.elicitation.request.message); return
    }
  }
  if (entry.kind === "input") { pushBlocks(entry.input.content, entry.id, entry.id); return }
  for (const step of entry.steps) pushStep(step)
  if (entry.last && entry.turn?.error) push(entry.steps.at(-1)?.id ?? entry.id, entry.turn.error)
}

export function searchTranscript(
  entries: readonly TranscriptEntry[],
  query: string,
  options: SessionSearchOptions,
  precompiled?: CompiledSessionSearch,
): SessionSearchResult {
  const compiled = precompiled !== undefined ? precompiled : compileSessionSearch(query, options)
  if (!compiled) return { matches: [], invalidRegex: false, capped: false }
  if (compiled.invalid) return { matches: [], invalidRegex: true, capped: false }

  const matches: SessionSearchMatch[] = []
  const counts = new Map<string, number>()
  let capped = false

  for (const entry of entries) {
    if (capped) break
    visitEntryChunks(entry, (entryId, text, disclosureKey) => {
      if (capped) return
      for (const hit of iterateMatches(text, compiled.regex, options.wholeWord)) {
        if (matches.length >= MAX_SESSION_SEARCH_MATCHES) { capped = true; return }
        const occurrence = counts.get(entryId) ?? 0
        counts.set(entryId, occurrence + 1)
        matches.push({ index: matches.length, rowId: entry.id, entryId, occurrenceInEntry: occurrence, disclosureKey, text: hit.text })
      }
    })
  }
  return { matches, invalidRegex: false, capped }
}

/** A page can span several turns. A jump must fetch the turn containing the
 * hit, even when a byte budget trims the rest of that page on the way back. */
export function transcriptRowSequences(entries: readonly TranscriptEntry[], events: readonly AgentEvent[]): Map<string, string> {
  const turnStarts = new Map<string, string>()
  const inputStarts = new Map<string, string>()
  for (const event of events) {
    if (event.turnId && !turnStarts.has(event.turnId)) turnStarts.set(event.turnId, event.seq)
    if (event.kind === "input") inputStarts.set((event.payload as AgentInput).id, event.seq)
  }
  let seq = events[0]?.seq ?? "0"
  const rows = new Map<string, string>()
  for (const entry of entries) {
    const start = entry.kind === "input" ? inputStarts.get(entry.input.id) : entry.turnId && turnStarts.get(entry.turnId)
    seq = start ?? seq
    rows.set(entry.id, seq)
  }
  return rows
}

/** Keep only locators between pages. A small RegExp capture can retain the
 * entire original message. The same routine merges a changed live tail. */
export function appendSearchPage(
  result: SessionSearchResult,
  entries: readonly TranscriptEntry[],
  events: readonly AgentEvent[],
  page: SessionSearchResult,
  end: number,
): void {
  if (!page.matches.length) return
  const locations = transcriptRowSequences(entries, events)
  for (const match of page.matches) {
    if (result.matches.length >= MAX_SESSION_SEARCH_MATCHES) { result.capped = true; return }
    const seq = locations.get(match.rowId)!
    result.matches.push({ ...match, text: undefined, index: result.matches.length, seq, ratio: Number(seq) / end })
  }
  result.capped = page.capped
}

export async function searchSessionHistory(
  history: SessionSearchHistory,
  query: string,
  options: SessionSearchOptions,
  active: () => boolean,
): Promise<SessionSearchResult> {
  const compiled = compileSessionSearch(query, options)
  const result: SessionSearchResult = { matches: [], invalidRegex: !!compiled?.invalid, capped: false }
  if (!compiled || compiled.invalid) return result
  const { snapshot } = history
  const end = Math.max(1, Number(snapshot.session.lastEventSeq))
  await history.scan(events => {
    if (!active()) return false
    if (!events.length) return true
    const entries = groupTranscript(projectConversation(events, snapshot), snapshot)
    const page = searchTranscript(entries, query, options, compiled)
    appendSearchPage(result, entries, events, page, end)
    return !result.capped
  }, active)
  return result
}

/** Estimates normalized vertical ruler positions (0–100) from row order and cached heights, bucketed to cap DOM nodes. */
export function computeSessionSearchMarkers(
  entries: readonly TranscriptEntry[],
  matches: readonly SessionSearchMatch[],
  activeIndex: number,
  rowHeights?: ReadonlyMap<string, number>,
  maxBuckets = SESSION_SEARCH_MARKER_BUCKETS,
): SessionSearchMarker[] {
  if (!matches.length || maxBuckets <= 0) return []
  const rowCenters = new Map<string, number>()
  let totalHeight = 0
  for (const entry of entries) {
    const measured = rowHeights?.get(entry.id)
    const height = measured && measured > 0 ? measured : (entry.kind === "input" ? INPUT_ROW_HEIGHT_ESTIMATE : RESPONSE_ROW_HEIGHT_ESTIMATE)
    rowCenters.set(entry.id, totalHeight + height / 2)
    totalHeight += height
  }
  const buckets = new Map<number, SessionSearchMarker>()
  for (const match of matches) {
    const center = rowCenters.get(match.rowId)
    if (center === undefined && match.ratio === undefined) continue
    const ratio = Math.min(1, Math.max(0, match.ratio ?? center! / totalHeight))
    const bucket = Math.min(maxBuckets - 1, Math.floor(ratio * maxBuckets))
    const active = match.index === activeIndex
    if (active || !buckets.has(bucket)) {
      buckets.set(bucket, { position: Math.round(ratio * 10000) / 100, active, matchIndex: match.index })
    }
  }
  return [...buckets.values()]
}

export function clearSessionSearchHighlights(container?: HTMLElement | null, scope?: string): void {
  for (const el of container?.querySelectorAll<HTMLElement>("[data-search-located]") ?? []) delete el.dataset.searchLocated
  if (!hasCustomHighlights()) return
  const names = sessionSearchHighlightNames(scope)
  CSS.highlights.delete(names.all)
  CSS.highlights.delete(names.active)
}

function* collectEntryRanges(el: HTMLElement, regex: RegExp, wholeWord: boolean, limit: number): Generator<void, Range[]> {
  const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT)
  const segments: { node: Text; start: number; end: number }[] = []
  let buffer = "", visited = 0
  for (let current = walker.nextNode(); current; current = walker.nextNode()) {
    if (++visited % 32 === 0) yield
    const node = current as Text, parent = node.parentElement
    if (!node.data.length || !parent || parent.closest("[data-message-actions], [aria-hidden='true'], script, style")) continue
    const owner = parent.closest<HTMLElement>("[data-conversation-entry]")
    if (owner && owner !== el) continue
    segments.push({ node, start: buffer.length, end: (buffer += node.data).length })
  }
  if (!segments.length) return []

  // RegExp matches are ordered and non-overlapping. Advance through the text
  // segments once, taking the next node for a start exactly on a boundary.
  let index = 0
  const ranges: Range[] = []
  for (const hit of iterateMatches(buffer, regex, wholeWord)) {
    while (segments[index]!.end <= hit.start) ++index
    const start = segments[index]!
    while (segments[index]!.end < hit.end) ++index
    const end = segments[index]!
    const range = new Range()
    range.setStart(start.node, hit.start - start.start)
    range.setEnd(end.node, hit.end - end.start)
    ranges.push(range)
    if (ranges.length === limit) break
    if (ranges.length % 32 === 0) yield
  }
  return ranges
}

/** A query owns its range cache. Detached virtual rows can be collected, and
 * a cancelled slice may never replace a newer query's CSS highlights. */
export async function applySessionSearchHighlights(
  container: HTMLElement,
  regex: RegExp,
  wholeWord: boolean,
  cache: WeakMap<HTMLElement, Range[]>,
  current: () => boolean,
  activeMatch?: SessionSearchMatch,
  scrollViewport?: HTMLElement,
  scope?: string,
): Promise<boolean> {
  const activeElement = activeMatch && (
    container.querySelector<HTMLElement>(`[data-conversation-entry="${CSS.escape(activeMatch.entryId)}"]`)
    ?? container.querySelector<HTMLElement>(`[data-conversation-row="${CSS.escape(activeMatch.rowId)}"]`)
  )
  const allRanges: Range[] = []
  let activeRange: Range | undefined
  if (hasCustomHighlights()) {
    let deadline = performance.now() + mainThreadBudgetMs
    const entries = new Set<HTMLElement>()
    // Give the active row first claim on the budget, even on a dense page.
    if (activeElement) entries.add(activeElement)
    for (const el of container.querySelectorAll<HTMLElement>("[data-conversation-entry]")) entries.add(el)
    for (const el of entries) {
      const limit = MAX_SESSION_SEARCH_MATCHES - allRanges.length
      if (!limit) break
      let ranges = cache.get(el)
      if (!ranges) {
        const walk = collectEntryRanges(el, regex, wholeWord, limit)
        for (;;) {
          if (performance.now() >= deadline) {
            await yieldToMain()
            if (!current()) return false
            deadline = performance.now() + mainThreadBudgetMs
          }
          const part = walk.next()
          if (part.done) { ranges = part.value; break }
        }
        // A partial result cannot be reused if this row becomes active next.
        if (ranges.length < limit && el.hasAttribute("data-conversation-entry")) cache.set(el, ranges)
      }
      allRanges.push(...(ranges.length > limit ? ranges.slice(0, limit) : ranges))
      if (activeMatch && el === activeElement) activeRange = ranges[Math.min(activeMatch.occurrenceInEntry, ranges.length - 1)]
    }
  }
  if (!current()) return false
  const rect = scrollViewport && activeRange?.getBoundingClientRect()
  const scrollTop = scrollViewport && rect && (rect.height > 0 || rect.width > 0)
    ? rect.top - scrollViewport.getBoundingClientRect().top + scrollViewport.scrollTop - scrollViewport.clientHeight / 2 + rect.height / 2
    : undefined

  const names = sessionSearchHighlightNames(scope)
  ensureScopedHighlightStyles(names.all, names.active)
  clearSessionSearchHighlights(container, scope)
  if (allRanges.length) { const h = new Highlight(...allRanges); h.priority = 0; CSS.highlights.set(names.all, h) }
  if (activeRange) { const h = new Highlight(activeRange); h.priority = 1; CSS.highlights.set(names.active, h) }
  else if (activeElement) activeElement.dataset.searchLocated = "true"
  if (scrollViewport) {
    if (scrollTop === undefined) activeElement?.scrollIntoView({ block: "center", behavior: "instant" })
    else scrollViewport.scrollTo({ top: Math.max(0, scrollTop), behavior: "instant" })
  }
  return true
}
