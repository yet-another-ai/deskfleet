import { useDebounceFn, useEventListener } from "@vueuse/core"
import { computed, nextTick, onBeforeUnmount, provide, ref, shallowRef, watch, type ComputedRef, type InjectionKey, type Ref } from "vue"
import type { TranscriptEntry } from "../services/agent-conversation.ts"
import {
  applySessionSearchHighlights,
  clearSessionSearchHighlights,
  compileSessionSearch,
  computeSessionSearchMarkers,
  searchTranscript,
  type SessionSearchMatch,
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
}

export function useSessionSearch(options: UseSessionSearchOptions) {
  const open = ref(false), query = ref(""), appliedQuery = ref(""), activeIndex = ref(-1)
  const caseSensitive = ref(false), wholeWord = ref(false), regex = ref(false)
  const transcriptSource = shallowRef<Readonly<Ref<TranscriptEntry[]>>>()

  const searchOptions = computed(() => ({ caseSensitive: caseSensitive.value, wholeWord: wholeWord.value, regex: regex.value }))
  const compiled = computed(() => (open.value ? compileSessionSearch(appliedQuery.value, searchOptions.value) : null))
  const result = computed(() => (open.value
    ? searchTranscript(transcriptSource.value?.value ?? [], appliedQuery.value, searchOptions.value, compiled.value)
    : { matches: [], invalidRegex: false, capped: false }))
  const activeMatch = computed<SessionSearchMatch | undefined>(() => {
    const list = result.value.matches
    return open.value && list.length && activeIndex.value >= 0 ? list[Math.min(activeIndex.value, list.length - 1)] : undefined
  })
  const markers = computed(() => (open.value && !options.loading() && !result.value.invalidRegex && result.value.matches.length
    ? computeSessionSearchMarkers(transcriptSource.value?.value ?? [], result.value.matches, activeIndex.value, options.rowHeights?.())
    : []))
  const pending = computed(() => open.value && query.value !== appliedQuery.value)

  let syncToken = 0, scrollingSync = false, scrollFrame: number | undefined

  async function syncHighlights(shouldScroll: boolean): Promise<void> {
    const token = ++syncToken, current = compiled.value, match = activeMatch.value
    if (!open.value || !current || current.invalid || !options.content.value) {
      scrollingSync = false
      clearSessionSearchHighlights(options.content.value)
      return
    }
    if (shouldScroll && match) {
      scrollingSync = true
      options.onBeforeNavigate()
      if (match.disclosureKey) options.expandDisclosure(match.disclosureKey)
      // Wait for :pinned/:locate-entry propagation, collapsible watchers, and DOM mount.
      await nextTick(); await nextTick(); await nextTick()
      if (token !== syncToken || !open.value || !options.content.value) return
      scrollingSync = false
    }
    applySessionSearchHighlights(options.content.value, current.regex, wholeWord.value, match, shouldScroll ? options.scroller.value : undefined)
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
    commitQuery.cancel(); syncToken += 1; scrollingSync = false
    open.value = false; activeIndex.value = -1
    clearSessionSearchHighlights(options.content.value)
  }

  watch(options.readingId, () => { open.value ? closeSearch() : clearSessionSearchHighlights(options.content.value) })

  useEventListener(options.scroller, "scroll", () => {
    if (!open.value || scrollingSync || !compiled.value || compiled.value.invalid || scrollFrame !== undefined) return
    scrollFrame = requestAnimationFrame(() => { scrollFrame = undefined; void syncHighlights(false) })
  }, { passive: true })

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
    commitQuery.cancel()
    if (scrollFrame !== undefined) cancelAnimationFrame(scrollFrame)
    clearSessionSearchHighlights(options.content.value)
  })

  return {
    open, query, pending, caseSensitive, wholeWord, regex, activeIndex, activeMatch, result, markers,
    openSearch, closeSearch, next: () => step(1), previous: () => step(-1),
  }
}
