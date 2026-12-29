import { useEventListener, useResizeObserver } from "@vueuse/core"
import { nextTick, shallowRef, watch, type Ref } from "vue"
import type { TranscriptEntry } from "../services/agent-conversation.ts"
import { rememberRowHeight, type ConversationReading } from "../stores/conversation-reading.ts"

type ElementRef = Readonly<Ref<HTMLElement | null>>

// DOM order is also layout order. Read O(log n) rectangles, even after
// scrolling through a long history, without visiting the Markdown trees.
function firstAfter(rows: HTMLElement[], y: number, edge: "top" | "bottom") {
  let start = 0, end = rows.length
  while (start < end) {
    const mid = Math.floor((start + end) / 2)
    if (rows[mid]!.getBoundingClientRect()[edge] <= y) start = mid + 1
    else end = mid
  }
  return start
}

/** Keep progressively loaded rows in normal flow. Compensate only for
 * actual movement of the reader's content. */
export function usePagedTranscript(
  list: ElementRef,
  viewport: ElementRef,
  keys: Readonly<Ref<string[]>>,
  rows: Readonly<Ref<TranscriptEntry[]>>,
  reading: Readonly<Ref<ConversationReading>>,
  enabled: () => boolean,
  adjusted: (top: number) => void,
) {
  const observed = shallowRef<HTMLElement[]>([])
  let inputs: HTMLElement[] = []
  function rowAt(y: number) {
    return observed.value[firstAfter(observed.value, y, "bottom")]
  }
  function inputAt(y: number) {
    return inputs[Math.max(0, firstAfter(inputs, y, "top") - 1)]?.dataset.conversationEntry
  }
  let anchor: { row: HTMLElement; target: Element; offset: number; scrollTop: number } | undefined

  function track() {
    const root = viewport.value
    if (!enabled() || !root?.clientHeight) {
      anchor = undefined
      return
    }
    const bounds = root.getBoundingClientRect()
    // Keep a retained row while it is still visible, even when the reader
    // has started scrolling back into a newly prepended answer.
    let row = anchor?.row
    const rect = row?.getBoundingClientRect()
    if (!rect || !row?.isConnected || rect.bottom <= bounds.top || rect.top >= bounds.bottom) row = rowAt(bounds.top)
    if (!row) {
      anchor = undefined
      return
    }
    // Several live subagents can share a single response row. Anchor a
    // tool or paragraph so changes to earlier siblings leave it in place.
    const hit = root.ownerDocument.elementFromPoint(bounds.left + bounds.width / 2, bounds.top + 48)
    const block = hit?.closest("p, pre, tr, li, h1, h2, h3, h4, h5, h6, [data-conversation-entry], [data-activity-group]")
    const target = block && row.contains(block) ? block : row
    anchor = { row, target, offset: target.getBoundingClientRect().top - bounds.top, scrollTop: root.scrollTop }
  }

  function compensate() {
    const root = viewport.value
    if (!enabled() || !root?.clientHeight || !anchor || !list.value?.contains(anchor.target)) return
    // Native scroll anchoring has already handled most reflows. Correct
    // the residual movement at scrollTop zero and on engines without it.
    const offset = anchor.target.getBoundingClientRect().top - root.getBoundingClientRect().top
    const delta = offset - anchor.offset
    if (root.scrollTop === anchor.scrollTop && Math.abs(delta) >= 0.5) {
      root.scrollTop += delta
      adjusted(root.scrollTop)
    }
  }

  useEventListener(viewport, "scroll", track, { passive: true })
  // When an update and a wheel share a frame, scroll can run before the
  // resize observer. Preserve any movement already applied by the browser,
  // then settle the changed row before scroll records a new reading point.
  watch(rows, (next, previous) => {
    if (!enabled()) return
    if (anchor) {
      const index = Number(anchor.row.dataset.index)
      if (next[index] === previous[index]) return
    }
    if (!anchor || viewport.value?.scrollTop !== anchor.scrollTop) track()
    void nextTick(compensate)
  })
  watch(keys, track)
  watch([list, keys], () => {
    observed.value = Array.from(list.value?.querySelectorAll<HTMLElement>(":scope > li[data-conversation-row]") ?? [])
    inputs = observed.value.filter(row => row.classList.contains("ui-conversation-input"))
    compensate()
    track()
  }, { flush: "post" })
  useResizeObserver(() => [list.value?.parentElement, ...observed.value], entries => {
    if (!viewport.value?.clientHeight) return
    for (const entry of entries) {
      const row = entry.target as HTMLElement
      const id = row.dataset.conversationRow
      const height = entry.borderBoxSize[0]?.blockSize ?? entry.contentRect.height
      if (!id || !height) continue
      rememberRowHeight(reading.value.rowHeights, id, height)
      // Let the browser skip offscreen rows only after their first real layout.
      if (!row.style.containIntrinsicBlockSize) {
        row.style.containIntrinsicBlockSize = `auto ${height}px`
        row.dataset.conversationMeasured = ""
      }
    }
    compensate()
    track()
  }, { box: "border-box" })
  return { track, rowAt, inputAt }
}
