import type { AgentCommand, AgentElicitation, AgentEvent, AgentInput, AgentPermission, AgentPreview, AgentRun, AgentSessionRecord, AgentSnapshot, AgentTurn } from "@deskfleet/protocol/agent"
import { isSubagentNotification } from "@deskfleet/protocol/agent-session-scope"
import { compactConversationSnapshot } from "@deskfleet/protocol/agent"
import { inactiveSnapshot } from "./agent-history-retention.ts"
import { createLiveEvents, followsTail } from "./agent-live-events.ts"
import { beforeEvent, eventBytes, fitHistory, liveBytes, readerBytes, residentTurns } from "./agent-history-turns.ts"
import { historyContentPage } from "@deskfleet/protocol/agent-history-content"
import { useTimeoutFn } from "@vueuse/core"
import { markRaw, toRaw, type Ref } from "vue"
import { AgentPreviews } from "../services/agent-preview.ts"
import { contiguousEvents, contiguousThrough, readerPrefixLength, replace, sequenceCompare, type AgentSessionView } from "./agent-sessions-shared.ts"

interface AgentSessionJournalOptions {
  views: Ref<Record<string, AgentSessionView>>
  sessions: Ref<Record<string, AgentSessionRecord>>
  optimisticInputs: Ref<Record<string, AgentInput>>
  deletedSessions: ReadonlySet<string>
  /** Sessions showing cached or retained history that the journal has not yet replaced. */
  retainedDisplays: Set<string>
  view(id: string): AgentSessionView
  updateSession(record: AgentSessionRecord): void
  commandReceived(command: AgentCommand): void
  configurationEventReceived(event: AgentEvent): void
  /** Runs after a Session's snapshot advanced through newly contiguous events. */
  snapshotAdvanced(id: string, snapshot: AgentSnapshot): void
  readHistory(id: string): Promise<void>
  cold: ReadonlySet<string>
  anchors: ReadonlyMap<string, string>
  isDisposed(): boolean
}

/**
 * Durable per-Session event journals, the snapshots folded from them, and the
 * display history with its ephemeral preview tail, batched per animation frame.
 */
export function useAgentSessionJournal(options: AgentSessionJournalOptions) {
  const { views, sessions, optimisticInputs, deletedSessions, retainedDisplays, view, updateSession, commandReceived } = options
  const journals = new Map<string, Map<string, AgentEvent>>()
  const journalTails = new Map<string, string>()
  const sizes = new Map<string, number>()
  const prefixBytes = new Map<string, number>()
  const previews = new AgentPreviews()
  const tails = createLiveEvents()
  const visiblePreviews = new Map<string, Set<string>>()
  const pendingPreviews = new Set<string>()
  let pendingEvents: AgentEvent[] = []
  let pendingBytes = 0
  const displayTimer = useTimeoutFn(flushDisplay, 33, { immediate: false })

  function journal(id: string): Map<string, AgentEvent> {
    let events = journals.get(id)
    if (!events) { events = new Map(); journals.set(id, events) }
    return events
  }
  function journalTail(id: string): string {
    return journalTails.get(id) ?? "0"
  }
  function ordered(id: string): AgentEvent[] {
    // Before the first cursor, a disconnected reader can still show a
    // buffered suffix. Never stitch it across an established watermark.
    const current = views.value[id]
    if (current && current.historySeq !== "0" && current.historySeq !== journalTail(id)) {
      return contiguousEvents(journal(id), current.historyAfter ?? "0")
    }
    return [...journal(id).values()].sort((a, b) => sequenceCompare(a.seq, b.seq))
  }
  function liveEvents(id: string): AgentEvent[] {
    const current = views.value[id]
    return current ? tails.read(current, () => ordered(id)) : []
  }
  function readerTail(id: string, current: AgentSessionView): AgentEvent[] {
    const live = ordered(id)
    if (current.hasLater || current.printing || retainedDisplays.has(id)) return live
    const older = readerPrefixLength(current)
    return older ? toRaw(current.events).slice(0, older).concat(live) : live
  }
  function showTail(id: string, displayed = readerTail(id, view(id)), preparedThrough?: string): void {
    const current = view(id)
    visiblePreviews.delete(id)
    const end = displayed.at(-1)?.seq
    // A prepared reader page already fits. Trimming from the live end again
    // can undo the page just read. Fit concurrent commits after that page.
    let older = 0
    if (!current.readers) {
      if (current.snapshot && end && end !== preparedThrough) {
        displayed = fitHistory(current.snapshot, displayed, !!preparedThrough, preparedThrough ?? options.anchors.get(id), readerBytes)
      }
      for (const event of displayed) {
        if (journal(id).has(event.seq)) break
        older += eventBytes(event)
      }
    }
    prefixBytes.set(id, older)
    current.hasEarlier = !!displayed.length && displayed[0]!.seq !== "1"
    current.hasLater = end !== displayed.at(-1)?.seq
    current.events = current.hasLater ? displayed : displayed.concat(takePreview(id, end ?? "0"))
  }
  function dropThrough(id: string, floor: string): void {
    const live = journal(id)
    for (const seq of live.keys()) if (sequenceCompare(seq, floor) <= 0) live.delete(seq)
    sizes.set(id, [...live.values()].reduce((size, event) => size + eventBytes(event), 0))
    if (sequenceCompare(floor, journalTail(id)) > 0) journalTails.set(id, floor)
    const current = view(id)
    // An old attached prefix cannot straddle a skipped checkpoint range.
    // A detached reader keeps its position and can still page forward.
    if (!current.hasLater && !current.printing) {
      const displayed = toRaw(current.events)
      if (current.readers && displayed.length && !retainedDisplays.has(id) && sequenceCompare(displayed[0]!.seq, current.historySeq) <= 0) {
        // The next checkpoint skips a gap. Keep the committed reader range
        // pageable instead of replacing it with the new live suffix.
        current.hasLater = true
        const last = displayed.findLastIndex(event => sequenceCompare(event.seq, current.historySeq) <= 0)
        if (last + 1 < displayed.length) current.events = displayed.slice(0, last + 1)
        visiblePreviews.delete(id)
      } else current.events = []
    }
    prefixBytes.delete(id)
  }
  function replaceTail(id: string, events: AgentEvent[]): void {
    const current = view(id)
    current.historyAfter = events.length ? beforeEvent(events[0]!) : "0"
    const live = journal(id)
    for (const seq of live.keys()) if (sequenceCompare(seq, current.historySeq) <= 0) live.delete(seq)
    for (const event of events) live.set(event.seq, markRaw(event))
    sizes.set(id, events.reduce((size, event) => size + eventBytes(event), 0))
  }
  function trim(id: string, current: AgentSessionView, additions: AgentEvent[]): AgentEvent[] | undefined {
    const snapshot = current.snapshot
    if (!snapshot || !additions.length || current.historySeq !== current.snapshotSeq || current.historySeq !== journalTail(id)) return
    const boundary = additions.some(event => event.kind === "turn" || event.kind === "input")
    const bytes = sizes.get(id) ?? 0
    const over = bytes > liveBytes || (!current.readers && bytes + (prefixBytes.get(id) ?? 0) > readerBytes)
    if (!over && !(boundary && snapshot.turns.length > residentTurns) && !additions.some(event => event.historyPart)) return
    // A mounted reader can span many pages. Only size and trim the journal.
    const events = current.readers ? ordered(id) : readerTail(id, current)
    const limited = fitHistory(snapshot, events, false, undefined, over ? liveBytes * 3 / 4 : liveBytes)
    if (limited === events) return
    const anchor = options.anchors.get(id)
    if (!current.readers && anchor && sequenceCompare(anchor, limited[0]!.seq) < 0) current.hasLater = true
    // Trimming just the reader prefix must not promote it into the live journal.
    if (limited.length < journal(id).size) replaceTail(id, limited)
    current.snapshot = compactConversationSnapshot(snapshot)
    return limited
  }
  function apply(event: AgentEvent, snapshot: AgentSnapshot): void {
    switch (event.kind) {
      case "session": snapshot.session = { ...event.payload as AgentSessionRecord }; break
      case "run": replace(snapshot.runs, event.payload as AgentRun, value => value.generation); break
      case "input": replace(snapshot.inputs, event.payload as AgentInput, value => value.id); break
      case "turn": replace(snapshot.turns, event.payload as AgentTurn, value => value.id); break
      case "permission": replace(snapshot.permissions, event.payload as AgentPermission, value => value.id); break
      case "elicitation": replace(snapshot.elicitations, event.payload as AgentElicitation, value => value.id); break
      case "command": commandReceived(event.payload as AgentCommand); break
    }
    snapshot.session.lastEventSeq = event.seq
  }
  function advance(id: string): void {
    const current = view(id)
    const events = journal(id)
    current.historySeq = contiguousThrough(current.historySeq, events)
    if (!current.snapshot) return
    let next = events.get((BigInt(current.snapshotSeq) + 1n).toString())
    // A display page can cover a journal sequence without carrying the
    // permission, question or other control state that belongs at that point.
    while (next && !next.historyPart?.requiresSnapshot) {
      apply(next, current.snapshot)
      current.snapshotSeq = next.seq
      next = events.get((BigInt(current.snapshotSeq) + 1n).toString())
    }
    if (sequenceCompare(current.snapshotSeq, sessions.value[id]?.lastEventSeq ?? "0") >= 0) updateSession(current.snapshot.session)
    options.snapshotAdvanced(id, current.snapshot)
  }
  function remember(events: Iterable<AgentEvent>, history?: { id: string; complete: boolean }): void {
    const changed = new Map<string, AgentEvent[]>()
    for (const event of events) {
      if (deletedSessions.has(event.sessionId)) continue
      if (options.cold.has(event.sessionId)) {
        const current = views.value[event.sessionId]
        if (event.kind === "command") commandReceived(event.payload as AgentCommand)
        options.configurationEventReceived(event)
        if (event.kind === "input") delete optimisticInputs.value[event.sessionId]
        if (current?.snapshot && sequenceCompare(event.seq, current.snapshotSeq) > 0) {
          apply(event, current.snapshot)
          current.snapshotSeq = event.seq
          if (event.kind !== "acp") {
            updateSession(current.snapshot.session)
            options.snapshotAdvanced(event.sessionId, current.snapshot)
            current.snapshot = inactiveSnapshot(current.snapshot)
          }
        }
        continue
      }
      const floor = views.value[event.sessionId]?.historyAfter
      if (floor && sequenceCompare(event.seq, floor) <= 0) continue
      if (journal(event.sessionId).has(event.seq)) continue
      markRaw(event)
      journal(event.sessionId).set(event.seq, event)
      sizes.set(event.sessionId, (sizes.get(event.sessionId) ?? 0) + eventBytes(event))
      if (sequenceCompare(event.seq, journalTails.get(event.sessionId) ?? "0") > 0) journalTails.set(event.sessionId, event.seq)
      if (event.kind === "session" && sequenceCompare(event.seq, sessions.value[event.sessionId]?.lastEventSeq ?? "0") >= 0) updateSession(event.payload as AgentSessionRecord)
      if (event.kind === "input") delete optimisticInputs.value[event.sessionId]
      const isMessage = event.kind === "input" && ["pending", "dispatching"].includes((event.payload as AgentInput).state)
        || event.kind === "acp" && "update" in event.payload && !isSubagentNotification(event.payload) && event.payload.update.sessionUpdate === "agent_message_chunk"
      const currentSession = isMessage ? sessions.value[event.sessionId] : undefined
      if (currentSession && (!currentSession.lastMessageAt || event.createdAt > currentSession.lastMessageAt)) currentSession.lastMessageAt = event.createdAt
      if (event.kind === "command") commandReceived(event.payload as AgentCommand)
      options.configurationEventReceived(event)
      const additions = changed.get(event.sessionId) ?? []
      additions.push(event)
      changed.set(event.sessionId, additions)
    }
    // A complete authoritative read also replaces a preview or confirms a
    // suffix supplied entirely by live notifications while subscribing.
    if (history?.complete && !changed.has(history.id)) {
      const current = views.value[history.id]
      if (current && (retainedDisplays.has(history.id) || current.historyAfter === current.historySeq)) changed.set(history.id, [])
    }
    for (const [id, received] of changed) {
      const current = view(id)
      const previous = current.historySeq
      advance(id)
      let additions = received
      // Fold original live controls into the authoritative snapshot first.
      // Only the journal and its rendered transcript keep the display page.
      if (!history) for (const [index, event] of additions.entries()) {
        if (event.kind === "acp" || eventBytes(event) <= 128 * 1024) continue
        const display = historyContentPage(event)
        if (display === event) continue
        journal(id).set(event.seq, markRaw(display))
        sizes.set(id, sizes.get(id)! - eventBytes(event) + eventBytes(display))
        additions[index] = display
      }
      // Notifications can overtake each other or a repair read. Publish
      // only the newly contiguous interval, including any events that
      // were buffered earlier. Ordered live batches keep their fast path.
      if (!history && current.historySeq !== "0") {
        if (current.historySeq === previous) continue
        if (current.historySeq !== journalTail(id) || BigInt(current.historySeq) - BigInt(previous) !== BigInt(received.length)) {
          additions = contiguousEvents(journal(id), previous)
        }
      }
      previews.committed(id, current.historySeq)
      // A repair may release more buffered events than the journal can keep.
      // Capture the contiguous display before advancing the journal floor.
      const repaired = current.readers && history?.id === id && current.events.length && !current.hasLater && !current.printing
        ? readerTail(id, current) : undefined
      const trimmed = trim(id, current, additions)
      tails.commit(current, trimmed || history?.id === id ? undefined : additions, () => ordered(id))
      if (history?.id === id && (history.complete || !retainedDisplays.has(id))) {
        if (!current.hasLater && !current.printing) showTail(id, repaired ?? trimmed)
        retainedDisplays.delete(id)
        continue
      }
      if (current.hasLater || current.printing) continue
      if (trimmed && !current.readers) { showTail(id, trimmed); continue }
      // A committed preview has exactly the same draft and sequence. Promote it
      // without replacing display history, even when a commit spans many frames.
      const visible = visiblePreviews.get(id)
      const appended = additions.filter(event => !visible?.delete(event.seq))
      // Live notifications normally extend the journal; only late history needs a full merge.
      if (followsTail(current.events, appended) && !retainedDisplays.has(id)) tails.append(current.events, appended)
      else if (retainedDisplays.has(id)) {
        const merged = new Map(current.events.map(event => [event.seq, event]))
        for (const event of journal(id).values()) merged.set(event.seq, event)
        current.events = contiguousEvents(merged)
      } else {
        current.events = readerTail(id, current)
        visiblePreviews.delete(id)
        retainedDisplays.delete(id)
      }
      appendPreview(id)
    }
  }
  function previewAfter(id: string, after: string): AgentEvent[] {
    const events = previews.after(id, after)
    if (events.length && after !== "0" && BigInt(events[0]!.seq) > BigInt(after) + 1n) return []
    return events.map(event => markRaw(event))
  }
  function takePreview(id: string, after: string): AgentEvent[] {
    const events = previewAfter(id, after)
    if (events.length) {
      let visible = visiblePreviews.get(id)
      if (!visible) { visible = new Set(); visiblePreviews.set(id, visible) }
      for (const event of events) visible.add(event.seq)
    }
    return events
  }
  function appendPreview(id: string): void {
    if (deletedSessions.has(id) || views.value[id]?.hasLater || views.value[id]?.printing || options.cold.has(id)) return
    const current = view(id)
    const events = takePreview(id, current.events.at(-1)?.seq ?? "0")
    if (events.length) tails.append(current.events, events)
  }
  function flushDisplay(recoverHistory = true): void {
    displayTimer.stop()
    const events = pendingEvents
    pendingEvents = []
    pendingBytes = 0
    remember(events)
    for (const id of pendingPreviews) appendPreview(id)
    pendingPreviews.clear()
    if (!recoverHistory || options.isDisposed()) return
    for (const id of new Set(events.map(event => event.sessionId))) {
      const current = views.value[id]
      if (!current?.snapshot || current.loading) continue
      if (sequenceCompare(current.historySeq, journalTail(id)) < 0 || sequenceCompare(current.snapshotSeq, current.historySeq) < 0) {
        void options.readHistory(id).catch(() => {})
      }
    }
  }
  function clearPreviews(): void {
    pendingPreviews.clear()
    visiblePreviews.clear()
    for (const id of previews.ids()) {
      previews.delete(id)
      if (views.value[id] && !views.value[id]!.hasLater && !views.value[id]!.printing) showTail(id)
    }
  }
  /** Queue a live event; streamed message chunks are batched, everything else flushes now. */
  function eventReceived(event: AgentEvent): void {
    if (event.kind === "acp") event = historyContentPage(event)
    pendingEvents.push(event)
    pendingBytes += eventBytes(event)
    if (pendingBytes >= 256 * 1024) { flushDisplay(); return }
    if (event.kind === "acp" && "update" in event.payload
      && ["agent_message_chunk", "agent_thought_chunk"].includes(event.payload.update.sessionUpdate)) {
      if (!displayTimer.isPending.value) displayTimer.start()
    } else flushDisplay()
  }
  function previewReceived(preview: AgentPreview): void {
    if (!deletedSessions.has(preview.sessionId) && !options.cold.has(preview.sessionId) && previews.receive(preview)) {
      pendingPreviews.add(preview.sessionId)
      if (!displayTimer.isPending.value) displayTimer.start()
    }
  }
  /** Drop queued display work without applying it. */
  function discardPendingDisplay(): void {
    displayTimer.stop()
    pendingEvents = []
    pendingBytes = 0
    pendingPreviews.clear()
  }
  function forgetJournal(sessionId: string): void {
    journals.delete(sessionId)
    journalTails.delete(sessionId)
    sizes.delete(sessionId)
    prefixBytes.delete(sessionId)
    previews.delete(sessionId)
    visiblePreviews.delete(sessionId)
  }
  return { journal, journalTail, dropThrough, ordered, liveEvents, showTail, previewAfter, sizes, advance, remember, flushDisplay, clearPreviews, eventReceived, previewReceived, discardPendingDisplay, forgetJournal }
}
