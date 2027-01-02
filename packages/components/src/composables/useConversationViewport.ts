import { defaultRangeExtractor, elementScroll, useVirtualizer, type Range } from "@tanstack/vue-virtual"
import { useResizeObserver } from "@vueuse/core"
import { computed, inject, onScopeDispose, ref, useTemplateRef, watch, type InjectionKey, type Ref } from "vue"
import type { TranscriptEntry } from "../services/agent-conversation.ts"
import { estimateConversationRowHeight } from "../services/conversation-layout.ts"
import { rememberRowHeight, type ConversationReading } from "../stores/conversation-reading.ts"
import { usePagedTranscript } from "./usePagedTranscript.ts"
import { panelMeasurements } from "./panel-viewport.ts"

/** Fallback when a page retains the joining event but changes its row key. */
export function capturePageOffset(root: HTMLElement, direction: "earlier" | "later", rowId: string) {
  if (direction === "earlier") {
    const fromEnd = root.scrollHeight - root.scrollTop
    return () => root.scrollHeight - fromEnd
  }
  // Only the joining response can tell us how far its text moved. An
  // earlier input can still be visible without moving at all.
  const top = root.scrollTop
  const row = root.querySelector<HTMLElement>(`[data-conversation-row="${CSS.escape(rowId)}"]`)
  if (!row) return () => top
  const bounds = root.getBoundingClientRect()
  const markers = "[data-conversation-entry], [data-activity-group]"
  // A group and its first tool share an ID but have different positions.
  const id = (el: HTMLElement) => el.dataset.conversationEntry ?? `group:${el.dataset.activityGroup}`
  const visible = new Map<string, number>()
  for (const el of row.querySelectorAll<HTMLElement>(markers)) {
    const rect = el.getBoundingClientRect()
    if (rect.height && rect.top < bounds.bottom && rect.bottom > bounds.top) visible.set(id(el), rect.top - bounds.top)
  }
  if (!visible.size) return () => top
  return () => {
    // The row key changed. Prefer a surviving child near the join and
    // fall back to its visible parent if the group collapsed.
    const mounted = root.querySelectorAll<HTMLElement>(markers)
    for (let i = mounted.length - 1; i >= 0; i--) {
      const el = mounted[i]!
      const before = visible.get(id(el))
      if (before === undefined) continue
      const rect = el.getBoundingClientRect()
      if (rect.height) return root.scrollTop + rect.top - root.getBoundingClientRect().top - before
    }
    return top
  }
}

export interface TranscriptNavigation {
  rows: Readonly<Ref<TranscriptEntry[]>>
  reveal: (id: string, active?: () => boolean) => Promise<boolean>
  settlePage?: (offset?: () => number) => void
  rowAt?: (y: number) => HTMLElement | undefined
  inputAt?: (y: number) => string | undefined
  takeVirtualTop: () => number | undefined
}
export const transcriptNavigationKey: InjectionKey<Ref<TranscriptNavigation | undefined>> = Symbol("transcript navigation")
export const conversationContextKey: InjectionKey<true> = Symbol("conversation context")
export const hasLaterHistoryKey: InjectionKey<Readonly<Ref<boolean>>> = Symbol("later conversation history")
export const pagedConversationKey: InjectionKey<Readonly<Ref<boolean>>> = Symbol("paged conversation")
export const followingConversationKey: InjectionKey<Readonly<Ref<boolean>>> = Symbol("following conversation")

/** Machine Sessions load history progressively. Standalone transcripts can
 * supply the entire history up front and still use a virtual viewport. */
export function useConversationViewport(
  rows: Readonly<Ref<TranscriptEntry[]>>,
  reading: Readonly<Ref<ConversationReading>>,
  key: (entry: TranscriptEntry) => string,
  locatedRow: () => string | undefined,
) {
  const list = useTemplateRef<HTMLOListElement>("transcript")
  const viewport = computed(() => list.value?.closest<HTMLElement>("[data-session-scroll-viewport]") ?? null)
  const focus = ref<string>()
  const margin = ref(0)
  const width = ref(0)
  const navigation = inject(transcriptNavigationKey, undefined)
  const following = inject(followingConversationKey, undefined)
  const paged = inject(pagedConversationKey, undefined)
  // A prepend or a later row measurement can move scrollTop to keep the
  // same row in place. Keep the browser's actual (possibly clamped) offset
  // as the baseline for the next scroll event.
  let virtualTop: number | undefined
  const scrollToFn: typeof elementScroll = (offset, options, instance) => {
    const before = instance.scrollElement?.scrollTop
    elementScroll(offset, options, instance)
    if (before !== instance.scrollElement?.scrollTop) virtualTop = instance.scrollElement?.scrollTop
  }
  function takeVirtualTop() {
    const top = virtualTop
    virtualTop = undefined
    return top
  }
  const keys = computed<string[]>(previous => {
    const next = rows.value.map(key)
    return previous?.length === next.length && next.every((id, i) => previous[i] === id) ? previous : next
  })
  function register(handle: TranscriptNavigation) {
    if (!navigation) return
    navigation.value = handle
    onScopeDispose(() => { if (navigation.value === handle) navigation.value = undefined })
  }
  const inFlow = () => rows.value.map((entry, index) => ({ entry, index, top: undefined }))
  function scrollToRow(index: number, onSettled?: (reached: boolean) => void) {
    const el = list.value?.querySelector<HTMLElement>(`[data-index="${index}"]`)
    el?.scrollIntoView({ block: "start", behavior: "instant" })
    onSettled?.(!!el)
  }
  if (paged?.value) {
    const { track, rowAt, inputAt } = usePagedTranscript(list, viewport, keys, rows, reading,
      () => !following?.value, top => { virtualTop = top })
    register({
      rows, takeVirtualTop, rowAt, inputAt,
      reveal: async id => rows.value.some(entry => entry.id === id),
      settlePage(offset) {
        const root = viewport.value
        if (!root) return
        if (offset) root.scrollTop = offset()
        virtualTop = root.scrollTop
        track()
      },
    })
    return { visible: computed(inFlow), height: computed(() => undefined), measure: undefined, focus, revealIndex: scrollToRow }
  }

  function updateMargin() {
    const root = viewport.value
    if (!root?.clientHeight || !list.value) return
    const bounds = list.value.getBoundingClientRect()
    margin.value = Math.round(bounds.top - root.getBoundingClientRect().top + root.scrollTop)
    width.value = Math.round(bounds.width)
  }
  useResizeObserver(() => list.value?.parentElement, updateMargin)
  watch(list, updateMargin, { flush: "post" })
  const enabled = computed(() => !!viewport.value && (!!navigation || rows.value.length >= 12))
  const options = computed(() => {
    const ids = keys.value
    const remembered = reading.value.rowHeights
    const available = width.value
    const extra = [locatedRow(), focus.value, ids.at(-1)].flatMap(id => id ? [ids.indexOf(id)] : []).filter(i => i >= 0)
    return {
      enabled: enabled.value, count: ids.length, getScrollElement: () => viewport.value, scrollToFn,
      // The status area can resize while reading. We opt out of browser
      // anchoring, so let TanStack anchor that space along with the rows.
      anchorTo: "end" as const, gap: 24, overscan: 3, paddingStart: margin.value,
      // Keep keyed prepend anchoring, but only pin a live reader to the end.
      scrollEndThreshold: following?.value === false ? -1 : 1,
      useAnimationFrameWithResizeObserver: true,
      getItemKey: (i: number) => ids[i]!,
      estimateSize: (i: number) => remembered.get(ids[i]!) ?? estimateConversationRowHeight(rows.value[i], available),
      rangeExtractor(range: Range) {
        const visible = defaultRangeExtractor(range)
        return extra.length ? [...new Set([...visible, ...extra])].sort((a, b) => a - b) : visible
      },
      ...panelMeasurements<HTMLLIElement>("li[data-conversation-row][data-index]", (element, height) => {
        const id = element.dataset.conversationRow
        if (id) rememberRowHeight(remembered, id, height)
      }),
    }
  })
  const virtualizer = useVirtualizer<HTMLElement, HTMLLIElement>(options)
  const visibleTarget = computed(() => {
    const hit = locatedRow()
    if (!hit) return
    const instance = virtualizer.value
    const top = instance.scrollOffset ?? 0
    const bottom = top + (instance.scrollRect?.height ?? 0)
    return instance.getVirtualItems().find(item => item.key === hit && item.end > top && item.start < bottom)?.index
  })
  watch([visibleTarget, () => following?.value], ([index, follow]) => {
    const instance = virtualizer.value
    if (index !== undefined) {
      instance.shouldAdjustScrollPositionOnItemSizeChange = item => item.index < index
    } else if (follow === false) {
      // Markdown can reflow several frames after a prepend, while the
      // default backward-scroll heuristic still ignores repeat measurements.
      instance.shouldAdjustScrollPositionOnItemSizeChange = (item, _, current) => {
        const top = current.scrollOffset ?? 0
        if (item.start >= top) return false
        // While entering a long reply from below, its *end* and the next
        // row are still visible. Keep their position through late reflows.
        return item.end <= top || !current.itemSizeCache.has(item.key)
          || (current.scrollDirection === "backward" && item.end < top + (current.scrollRect?.height ?? 0))
      }
    } else instance.shouldAdjustScrollPositionOnItemSizeChange = undefined
  }, { immediate: true })
  const virtual = computed(() => enabled.value && virtualizer.value.getVirtualItems().length > 0)
  // The actual status area already occupies this space outside the list.
  const height = computed(() => virtual.value ? Math.max(0, virtualizer.value.getTotalSize() - margin.value) + "px" : undefined)
  // The Vue adapter runs before the list grows. Let TanStack retry its
  // clamped writes after each height commit, including late measurements.
  watch(height, () => {
    if (enabled.value) virtualizer.value._willUpdate()
  }, { flush: "post" })
  const visible = computed(() => {
    const entries = rows.value
    if (!entries.length || !enabled.value && (list.value || entries.length < 12)) {
      return inFlow()
    }
    const items = virtualizer.value.getVirtualItems()
    if (!items.length) {
      // Before layout (also in non-layout test renderers), avoid a full-history mount.
      if (entries.length < 12) return inFlow()
      const last = entries.length - 1
      const indices = options.value.rangeExtractor({ startIndex: last, endIndex: last, count: entries.length, overscan: 3 })
      return indices.map(index => ({ entry: entries[index]!, index, top: undefined }))
    }
    return items.flatMap(item => {
      const entry = entries[item.index]
      return entry ? [{ entry, index: item.index, top: (item.start - margin.value) + "px" }] : []
    })
  })
  // A callback ref handles mount and unmount. Vue reuses keyed elements on
  // prepend, so refresh their indices after a window change as well.
  function measure(element: unknown) {
    if (enabled.value) virtualizer.value.measureElement(element instanceof HTMLLIElement ? element : null)
  }
  watch(keys, () => {
    if (enabled.value) list.value?.querySelectorAll<HTMLLIElement>(":scope > li[data-index]").forEach(measure)
  }, { flush: "post" })
  let revealGeneration = 0
  function revealIndex(index: number, onSettled?: (reached: boolean) => void, active?: () => boolean) {
    if (index < 0 || index >= rows.value.length || active?.() === false) return onSettled?.(false)
    const current = ++revealGeneration
    if (!virtual.value) return scrollToRow(index, onSettled)
    const instance = virtualizer.value
    // scrollToIndex can retry on later frames after the list grows. A newer
    // command already owns the virtualizer before the old onSettled runs.
    const stop = active && watch(active, valid => {
      if (!valid && current === revealGeneration) instance.cancelScroll()
    }, { flush: "sync" })
    instance.scrollToIndex(index, { align: "start", onSettled(reached) {
      stop?.()
      onSettled?.(reached)
    } })
  }
  function reveal(id: string, active?: () => boolean) {
    if (!virtual.value) return Promise.resolve(active?.() !== false && rows.value.some(entry => entry.id === id))
    return new Promise<boolean>(resolve => revealIndex(rows.value.findIndex(entry => entry.id === id), resolve, active))
  }
  register({ rows, reveal, takeVirtualTop })
  return { visible, height, measure, focus, revealIndex }
}
