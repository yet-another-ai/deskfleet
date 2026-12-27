import { defaultRangeExtractor, elementScroll, useVirtualizer, type Range } from "@tanstack/vue-virtual"
import { useEventListener, useResizeObserver } from "@vueuse/core"
import { computed, inject, nextTick, onScopeDispose, ref, useTemplateRef, watch, type InjectionKey, type Ref } from "vue"
import type { TranscriptEntry } from "../services/agent-conversation.ts"
import { estimateConversationRowHeight } from "../services/conversation-layout.ts"
import { rememberRowHeight, type ConversationReading } from "../stores/conversation-reading.ts"
import { panelMeasurements } from "./panel-viewport.ts"

type PageAnchor = "earlier" | "later" | { row: string } | (() => number)

/** Fallback when a page retains the joining event but changes its row key. */
export function capturePageOffset(root: HTMLElement, direction: "earlier" | "later", rowId: string) {
  if (direction === "earlier") {
    const fromEnd = root.scrollHeight - root.scrollTop
    return () => root.scrollHeight - fromEnd
  }
  // Only the joining response can tell us how far its text moved. An
  // earlier input can still be visible without moving at all.
  const top = root.scrollTop
  const row = [...root.querySelectorAll<HTMLElement>("[data-conversation-row]")].find(el => el.dataset.conversationRow === rowId)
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
  reveal: (id: string) => Promise<boolean>
  settlePage: (anchor?: PageAnchor) => Promise<void>
  takeVirtualTop: () => number | undefined
}
export const transcriptNavigationKey: InjectionKey<Ref<TranscriptNavigation | undefined>> = Symbol("transcript navigation")
export const printingConversationKey: InjectionKey<Readonly<Ref<boolean>>> = Symbol("printing conversation")
export const hasLaterHistoryKey: InjectionKey<Readonly<Ref<boolean>>> = Symbol("later conversation history")
export const followingConversationKey: InjectionKey<Readonly<Ref<boolean>>> = Symbol("following conversation")

/** Keep the normal document order and the pane's existing scroll element. The
 * virtualizer owns measuring, compensating height changes and prepend anchoring. */
export function useConversationViewport(
  rows: Readonly<Ref<TranscriptEntry[]>>,
  reading: Readonly<Ref<ConversationReading>>,
  key: (entry: TranscriptEntry) => string,
  locatedRow: () => string | undefined,
) {
  const list = useTemplateRef<HTMLOListElement>("transcript")
  const viewport = computed(() => list.value?.closest<HTMLElement>("[data-session-scroll-viewport]") ?? null)
  const preparing = inject(printingConversationKey, undefined)
  const nativePrint = ref(false)
  const printing = computed(() => nativePrint.value || !!preparing?.value)
  const focus = ref<string>()
  const margin = ref(0)
  const width = ref(0)
  const navigation = inject(transcriptNavigationKey, undefined)
  const following = inject(followingConversationKey, undefined)
  const retainedRow = ref<string>()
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
  async function settlePage(anchor?: PageAnchor) {
    retainedRow.value = typeof anchor === "object" ? anchor.row : undefined
    if (enabled.value) {
      // During a wheel gesture measureElement defers to ResizeObserver. A
      // first measurement after landing would apply the entire height of a
      // newly keyed response as another scroll adjustment.
      const instance = virtualizer.value
      const ids = keys.value
      const measured = Array.from(list.value?.querySelectorAll<HTMLLIElement>(":scope > li[data-index]") ?? [],
        row => ({ index: instance.indexFromElement(row), height: row.offsetHeight }))
      for (const { index, height } of measured) if (height) instance.resizeItem(index, height)
      await nextTick()
      if (!viewport.value || ids !== keys.value) return
    }
    // A disjoint window has no retained key for the virtualizer to anchor.
    // Track its joining edge through the first measurements of the new rows.
    if (anchor === "earlier") virtualizer.value.scrollToEnd()
    if (anchor === "later") virtualizer.value.scrollToOffset(0)
    if (typeof anchor === "function" && viewport.value) virtualizer.value.scrollToOffset(anchor())
    // A shorter list can clamp scrollTop without calling scrollToFn.
    virtualTop = viewport.value?.scrollTop
  }
  useEventListener("beforeprint", () => { nativePrint.value = true })
  useEventListener("afterprint", () => { nativePrint.value = false })
  function updateMargin() {
    const root = viewport.value
    if (!root?.clientHeight || !list.value) return
    const bounds = list.value.getBoundingClientRect()
    margin.value = Math.round(bounds.top - root.getBoundingClientRect().top + root.scrollTop)
    width.value = Math.round(bounds.width)
  }
  useResizeObserver(() => list.value?.parentElement, updateMargin)
  watch(list, () => {
    retainedRow.value = undefined
    updateMargin()
  }, { flush: "post" })
  const enabled = computed(() => !!viewport.value && !printing.value && (!!navigation || rows.value.length >= 12))
  // A captured key array lets the library compare the old and new window even
  // when a prepend simultaneously evicts the tail and leaves count unchanged.
  const keys = computed<string[]>(previous => {
    const next = rows.value.map(key)
    return previous?.length === next.length && next.every((id, i) => previous[i] === id) ? previous : next
  })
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
      // Even a distance of zero can be the middle of a paged response.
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
  // A newly prepended response can reflow while the reader is already
  // scrolling into it. Anchor the original row like a search hit while it
  // remains visible. Its screen position can still move with each gesture.
  const visibleTarget = computed(() => {
    const hit = locatedRow()
    const retained = retainedRow.value
    if (!hit && !retained) return
    const instance = virtualizer.value
    const top = instance.scrollOffset ?? 0
    const bottom = top + (instance.scrollRect?.height ?? 0)
    const visibleIndex = (id?: string) => id === undefined ? undefined : instance.getVirtualItems()
      .find(item => item.key === id && item.end > top && item.start < bottom)?.index
    return visibleIndex(hit) ?? visibleIndex(retained)
  })
  watch([visibleTarget, () => following?.value], ([index, follow]) => {
    if (follow || index === undefined) retainedRow.value = undefined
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
    if (!entries.length || !enabled.value && (list.value || entries.length < 12 || printing.value)) {
      return entries.map((entry, index) => ({ entry, index, top: undefined }))
    }
    const items = virtualizer.value.getVirtualItems()
    if (!items.length) {
      // Before layout (also in non-layout test renderers), avoid a full-history mount.
      if (entries.length < 12) return entries.map((entry, index) => ({ entry, index, top: undefined }))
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
  function revealIndex(index: number, onSettled?: (reached: boolean) => void) {
    if (index < 0 || index >= rows.value.length) return onSettled?.(false)
    if (virtual.value) virtualizer.value.scrollToIndex(index, { align: "start", onSettled })
    else {
      list.value?.querySelector<HTMLElement>(`[data-index="${index}"]`)?.scrollIntoView({ block: "start", behavior: "instant" })
      onSettled?.(true)
    }
  }
  function reveal(id: string) {
    if (!virtual.value) return Promise.resolve(rows.value.some(entry => entry.id === id))
    return new Promise<boolean>(resolve => revealIndex(rows.value.findIndex(entry => entry.id === id), resolve))
  }
  if (navigation) {
    const handle = { rows, reveal, settlePage, takeVirtualTop }
    navigation.value = handle
    onScopeDispose(() => { if (navigation.value === handle) navigation.value = undefined })
  }
  return { visible, height, measure, focus, printing, revealIndex }
}
