import { useEventListener, useIntersectionObserver, useResizeObserver } from "@vueuse/core"
import { shallowRef, watch, type Ref } from "vue"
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
    // A reply can span many screens. Anchor a paragraph inside it so a
    // diagram or image loading earlier in the same reply cannot move it.
    const hit = root.ownerDocument.elementFromPoint(bounds.left + bounds.width / 2, bounds.top + 48)
    const block = hit?.closest("p, pre, tr, li, h1, h2, h3, h4, h5, h6")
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
      const id = (entry.target as HTMLElement).dataset.conversationRow
      const height = entry.borderBoxSize[0]?.blockSize ?? entry.contentRect.height
      if (id && height) rememberRowHeight(reading.value.rowHeights, id, height)
    }
    compensate()
    track()
  }, { box: "border-box" })
  // Opt in only once the browser has laid the row out offscreen. The
  // measured fallback keeps its space until the UA remembers its own size.
  useIntersectionObserver(() => observed.value.filter(row => !row.style.containIntrinsicBlockSize), (entries, observer) => {
    for (const entry of entries) {
      if (entry.isIntersecting || !entry.boundingClientRect.height) continue
      const row = entry.target as HTMLElement
      row.style.containIntrinsicBlockSize = `auto ${entry.boundingClientRect.height}px`
      row.dataset.conversationMeasured = ""
      observer.unobserve(row)
    }
  }, { root: viewport })
  return { track, rowAt, inputAt }
}
