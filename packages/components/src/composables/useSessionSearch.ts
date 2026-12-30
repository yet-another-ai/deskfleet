import { useDebounceFn, useEventListener, useMutationObserver } from "@vueuse/core"
import { computed, nextTick, onBeforeUnmount, provide, ref, shallowRef, toRaw, watch, type ComputedRef, type InjectionKey, type Ref } from "vue"
import type { TranscriptEntry } from "../services/agent-conversation.ts"
import {
  applySessionSearchHighlights,
  appendSearchPage,
  clearSessionSearchHighlights,
  compileSessionSearch,
  computeSessionSearchMarkers,
  searchSessionHistory,
  searchTranscript,
  type SessionSearchHistory,
  type SessionSearchMatch,
  type SessionSearchResult,
} from "../services/session-search.ts"

export interface SessionSearchContext {
  registerTranscript: (source: Readonly<Ref<TranscriptEntry[]>>) => () => void
  activeMatch: ComputedRef<SessionSearchMatch | undefined>
  openSearch: (initialQuery?: string) => void
}
export const sessionSearchKey: InjectionKey<SessionSearchContext> = Symbol("session-search")

export interface UseSessionSearchOptions {
  pane: Readonly<Ref<HTMLElement | null>>; content: Readonly<Ref<HTMLElement | null>>; scroller: Readonly<Ref<HTMLElement | undefined>>
  readingId: () => string; revision: () => unknown; loading: () => boolean | undefined; disabled: () => boolean
  onBeforeNavigate: () => void; expandDisclosure: (key: string) => void; focusSearchInput: () => void
  rowHeights?: () => ReadonlyMap<string, number>
  history?: () => SessionSearchHistory | undefined
  revealMatch?: (match: SessionSearchMatch, active: () => boolean) => Promise<boolean>
}

export function useSessionSearch(options: UseSessionSearchOptions) {
  const open = ref(false), query = ref(""), appliedQuery = ref(""), activeIndex = ref(-1)
  const caseSensitive = ref(false), wholeWord = ref(false), regex = ref(false)
  const transcriptSource = shallowRef<Readonly<Ref<TranscriptEntry[]>>>()
  const scanned = shallowRef<SessionSearchResult>()
  const scanning = ref(false), error = ref(false), retry = ref(0)

  const searchOptions = computed(() => ({ caseSensitive: caseSensitive.value, wholeWord: wholeWord.value, regex: regex.value }))
  const compiled = computed(() => (open.value ? compileSessionSearch(appliedQuery.value, searchOptions.value) : null))
  const result = computed(() => (open.value && !scanning.value && !error.value
    ? scanned.value ?? searchTranscript(transcriptSource.value?.value ?? [], appliedQuery.value, searchOptions.value, compiled.value)
    : { matches: [], invalidRegex: false, capped: false }))
  const activeMatch = computed<SessionSearchMatch | undefined>(() => {
    const list = result.value.matches
    return open.value && list.length && activeIndex.value >= 0 ? list[Math.min(activeIndex.value, list.length - 1)] : undefined
  })
  const markers = computed(() => (open.value && !options.loading() && !result.value.invalidRegex && result.value.matches.length
    ? computeSessionSearchMarkers(scanned.value ? [] : transcriptSource.value?.value ?? [], result.value.matches, activeIndex.value, options.rowHeights?.())
    : []))
  const editing = computed(() => open.value && query.value !== appliedQuery.value)
  const pending = computed(() => editing.value || scanning.value)

  let syncToken = 0, scrollingSync = false, pendingScroll = false, highlightFrame: number | undefined
  let ranges = new WeakMap<HTMLElement, Range[]>()
  function cancelJump() {
    ++syncToken
    scrollingSync = false
    pendingScroll = false
  }
  function interruptNavigation() {
    if (scrollingSync || pendingScroll) cancelJump()
  }
  let lastOnReady = false
  let scannedThrough: string | undefined
  // While streaming, re-search the loaded tail and keep earlier locators.
  const updateTail = useDebounceFn(() => {
    const previous = scanned.value
    const tail = options.history?.()?.tail
    const entries = transcriptSource.value?.value
    const end = tail?.at(-1)?.seq
    if (!previous || previous.capped || !tail || !entries || !end || end === scannedThrough) return
    const first = BigInt(tail[0]!.seq)
    const matches = previous.matches.filter(match => BigInt(match.seq!) < first)
    const next = { ...previous, matches }
    appendSearchPage(next, entries, tail, searchTranscript(entries, appliedQuery.value, searchOptions.value, compiled.value), Number(end))
    scannedThrough = end
    scanned.value = next
  }, 150, { maxWait: 600 })
  watch(() => scanned.value && options.history?.()?.tail?.at(-1)?.seq, seq => {
    if (seq && seq !== scannedThrough) void updateTail()
  }, { flush: "post" })

  // Loading more pages, including a jump to a match, must not restart a scan.
  // Capture the snapshot only when starting a query.
  watch(() => open.value && !!options.history?.(), paged => {
    if (!paged) {
      // Once every page is loaded, the transcript tracks new tokens directly.
      // Invalidate an unfinished scan, but let a jump that loaded the final
      // page finish aligning its match.
      if (scanning.value) ++retry.value
      else {
        updateTail.cancel()
        scanned.value = undefined
        error.value = false
      }
    } else if (!scanned.value && !scanning.value && !error.value && compiled.value) ++retry.value
  })
  watch([compiled, editing, () => options.loading(), retry], async ([expression, changing, loading], _, onCleanup) => {
    cancelJump()
    ranges = new WeakMap()
    if (open.value) clearSessionSearchHighlights(options.content.value, options.readingId())
    updateTail.cancel()
    scanned.value = undefined
    scanning.value = false
    error.value = false
    lastOnReady = false
    if (!expression || expression.invalid || changing || loading) return
    const history = options.history?.()
    if (!history) return
    let cancelled = false
    onCleanup(() => { cancelled = true })
    scanning.value = true
    scannedThrough = history.snapshot.session.lastEventSeq
    try {
      const source = { scan: history.scan, snapshot: toRaw(history.snapshot) }
      const found = await searchSessionHistory(source, appliedQuery.value, searchOptions.value, () => !cancelled)
      if (cancelled) return
      scanned.value = found
      activeIndex.value = !found.matches.length ? -1 : lastOnReady ? found.matches.length - 1 : 0
    } catch {
      if (!cancelled) error.value = true
    } finally {
      if (!cancelled) {
        scanning.value = false
        void syncHighlights(activeIndex.value >= 0)
      }
    }
  }, { flush: "sync" })

  async function syncHighlights(shouldScroll: boolean): Promise<void> {
    const token = ++syncToken, current = compiled.value, match = activeMatch.value
    if (!open.value || pending.value || options.loading() || error.value || !current || current.invalid || !options.content.value) {
      cancelJump()
      clearSessionSearchHighlights(options.content.value, options.readingId())
      return
    }
    if (shouldScroll && match) {
      scrollingSync = true
      options.onBeforeNavigate()
      if (options.revealMatch) {
        try {
          if (!await options.revealMatch(match, () => token === syncToken)) {
            if (token === syncToken) cancelJump()
            return
          }
        } catch {
          if (token === syncToken) { scrollingSync = false; error.value = true }
          return
        }
        if (token !== syncToken || !open.value) return
      }
      if (match.disclosureKey) options.expandDisclosure(match.disclosureKey)
      // Wait for the active match to propagate, disclosures to open and rows to mount.
      await nextTick(); await nextTick(); await nextTick()
      if (token !== syncToken || !open.value || !options.content.value) return
      scrollingSync = false
      pendingScroll = true
    }
    const container = options.content.value
    const active = () => token === syncToken && options.content.value === container
    const applied = await applySessionSearchHighlights(container, current.regex, wholeWord.value, ranges, active, match, pendingScroll ? options.scroller.value : undefined, options.readingId())
    if (applied && active()) pendingScroll = false
  }

  function applyAndReset(shouldScroll = true): void {
    commitQuery.cancel()
    appliedQuery.value = query.value
    const count = result.value.matches.length
    activeIndex.value = count > 0 ? 0 : -1
    void syncHighlights(shouldScroll && count > 0)
  }

  const commitQuery = useDebounceFn(() => { if (open.value) applyAndReset(true) }, 120)

  watch(query, value => {
    if (!open.value || value === appliedQuery.value) return
    if (!value) applyAndReset(false)
    else void commitQuery()
  })
  watch([caseSensitive, wholeWord, regex], () => { if (open.value) applyAndReset(true) })
  watch([() => result.value.matches.length, () => options.revision(), () => options.loading()], ([count, , loading]) => {
    if (!open.value) return
    activeIndex.value = count === 0 ? -1 : activeIndex.value < 0 ? 0 : Math.min(activeIndex.value, count - 1)
    if (!loading && !scrollingSync) void syncHighlights(false)
  }, { flush: "post" })

  function step(delta: 1 | -1): void {
    commitQuery.cancel()
    const flushed = appliedQuery.value !== query.value
    if (flushed) appliedQuery.value = query.value
    if (error.value) ++retry.value
    if (scanning.value) { lastOnReady = delta < 0; return }
    const count = result.value.matches.length
    if (!count) { activeIndex.value = -1; void syncHighlights(false); return }
    activeIndex.value = flushed ? (delta > 0 ? 0 : count - 1) : (activeIndex.value + delta + count) % count
    void syncHighlights(true)
  }

  function openSearch(initialQuery?: string): void {
    commitQuery.cancel()
    const wasOpen = open.value
    let seed = initialQuery
    if (seed === undefined && !wasOpen) {
      const sel = window.getSelection()
      const text = sel && !sel.isCollapsed && (!options.pane.value || !sel.anchorNode || options.pane.value.contains(sel.anchorNode))
        ? sel.toString().trim() : ""
      if (text && !/[\r\n]/.test(text)) seed = text
    }
    if (seed !== undefined) query.value = seed
    appliedQuery.value = query.value
    open.value = true
    const jump = result.value.matches.length > 0 && (!wasOpen || initialQuery !== undefined || activeIndex.value < 0)
    if (jump) activeIndex.value = 0
    void syncHighlights(jump)
    options.focusSearchInput()
  }

  function closeSearch(): void {
    commitQuery.cancel(); cancelJump()
    open.value = false; activeIndex.value = -1
    clearSessionSearchHighlights(options.content.value, options.readingId())
  }

  watch(options.readingId, () => { open.value ? closeSearch() : clearSessionSearchHighlights(options.content.value, options.readingId()) })

  // Scrolling alone does not change DOM ranges. Rebuild only when the
  // transcript gains rows, text streams in, or a disclosure changes.
  useMutationObserver(() => open.value ? options.content.value : null, records => {
    for (const record of records) {
      const target = record.target instanceof HTMLElement ? record.target : record.target.parentElement
      const owner = target?.closest<HTMLElement>("[data-conversation-entry], [data-conversation-row]")
      if (owner) ranges.delete(owner)
      if (record.type === "attributes") {
        for (const child of target?.querySelectorAll<HTMLElement>("[data-conversation-entry]") ?? []) ranges.delete(child)
      }
    }
    if (scrollingSync || pending.value || !compiled.value || compiled.value.invalid) return
    ++syncToken
    if (highlightFrame !== undefined) return
    highlightFrame = requestAnimationFrame(() => {
      highlightFrame = undefined
      if (!scrollingSync && open.value) void syncHighlights(false)
    })
  }, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ["data-conversation-entry", "aria-hidden", "data-message-actions"] })

  useEventListener(window, "keydown", (event: KeyboardEvent) => {
    if (event.defaultPrevented || options.disabled() || !(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey || event.key.toLowerCase() !== "f") return
    const root = options.pane.value
    if (!root?.isConnected) return
    if (event.target instanceof Element) {
      if (event.target.closest("[data-terminal-surface], [role='dialog']")) return
      const other = event.target.closest("[data-session-conversation-pane]")
      if (other && other !== root) return
    }
    event.preventDefault()
    openSearch()
  })

  provide(sessionSearchKey, {
    registerTranscript: source => {
      transcriptSource.value = source
      return () => { if (transcriptSource.value === source) transcriptSource.value = undefined }
    },
    activeMatch,
    openSearch,
  })

  onBeforeUnmount(() => {
    ++syncToken
    updateTail.cancel()
    commitQuery.cancel()
    if (highlightFrame !== undefined) cancelAnimationFrame(highlightFrame)
    clearSessionSearchHighlights(options.content.value, options.readingId())
  })

  return {
    open, query, pending, error, caseSensitive, wholeWord, regex, activeIndex, activeMatch, result, markers,
    openSearch, closeSearch, interruptNavigation, next: () => step(1), previous: () => step(-1),
    registerTranscript: (source: Readonly<Ref<TranscriptEntry[]>>) => {
      transcriptSource.value = source
      return () => { if (transcriptSource.value === source) transcriptSource.value = undefined }
    },
  }
}
