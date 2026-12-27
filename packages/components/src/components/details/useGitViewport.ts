import { defaultRangeExtractor, useVirtualizer, type Range } from "@tanstack/vue-virtual"
import { computed } from "vue"
import type { GitChangeKind } from "@deskfleet/protocol/git"
import { panelMeasurements } from "../../composables/panel-viewport.ts"

interface Section<Repository, Row> {
  repository: Repository
  groups: { kind: GitChangeKind; count: number; rows: Row[] }[]
}

/** Checkout headings, group headings and variable-height rows share one
 * scroll area. Keep their DOM order and the active comment editor intact. */
export function useGitViewport<Repository extends { id: string }, Row>(
  sections: () => Section<Repository, Row>[],
  getScrollElement: () => HTMLElement | null,
  rowKey: (repositoryId: string, kind: GitChangeKind, row: Row) => string,
  rowHeight: number,
  pinnedKey?: () => string | undefined,
) {
  const layout = computed(() => {
    const keys: string[] = []
    const indexed = sections().map(({ repository, groups }) => {
      const index = keys.push(`repo\0${repository.id}`) - 1
      const children = groups.map(({ kind, count, rows }) => {
        const index = keys.push(`group\0${repository.id}\0${kind}`) - 1
        for (const row of rows) keys.push(rowKey(repository.id, kind, row))
        return { kind, count, rows, index }
      })
      return { repository, groups: children, index, end: keys.length }
    })
    return { keys, sections: indexed }
  })
  const windowed = computed(() => layout.value.keys.length > 32)
  const options = computed(() => {
    const { keys } = layout.value
    const pin = pinnedKey?.()
    const pinned = pin ? keys.indexOf(pin) : -1
    return {
      enabled: windowed.value,
      count: keys.length,
      getItemKey: (index: number) => keys[index]!,
      getScrollElement,
      estimateSize: () => rowHeight,
      overscan: 3,
      useAnimationFrameWithResizeObserver: true,
      ...panelMeasurements("[data-index]"),
      rangeExtractor(range: Range) {
        const indices = defaultRangeExtractor(range)
        if (pinned < 0 || indices.includes(pinned)) return indices
        return [...indices, pinned].sort((a, b) => a - b)
      },
    }
  })
  const virtualizer = useVirtualizer<HTMLElement, HTMLElement>(options)
  // A remounted card can span the top edge of the viewport. Compensate
  // height changes above that card, without moving the lines being read.
  virtualizer.value.shouldAdjustScrollPositionOnItemSizeChange = (item, _, instance) =>
    item.end <= (instance.scrollOffset ?? 0)
  const visible = computed(() => {
    const { keys, sections } = layout.value
    const items = windowed.value ? virtualizer.value.getVirtualItems() : []
    // Bound the initial mount even before the scroll area has a measured size.
    const indices = items.length ? items.map(item => item.index)
      : windowed.value ? options.value.rangeExtractor({ startIndex: 0, endIndex: 15, count: keys.length, overscan: 0 })
      : keys.map((_, index) => index)
    const positions = new Map(items.map(item => [item.index, { position: "absolute" as const, insetInline: 0, top: `${item.start}px` }]))
    const attrs = (index: number) => ({ "data-index": index, style: positions.get(index) })
    return {
      height: items.length ? `${virtualizer.value.getTotalSize()}px` : undefined,
      sections: sections.flatMap(section => {
        const members = indices.filter(i => i >= section.index && i < section.end)
        if (!members.length) return []
        return [{
          repository: section.repository,
          header: members.includes(section.index) ? attrs(section.index) : undefined,
          groups: section.groups.flatMap(group => {
            const header = members.includes(group.index) ? attrs(group.index) : undefined
            const rows = members.filter(i => i > group.index && i <= group.index + group.rows.length)
              .map(i => ({ row: group.rows[i - group.index - 1]!, key: keys[i]!, attrs: attrs(i) }))
            return header || rows.length ? [{ kind: group.kind, count: group.count, header, rows }] : []
          }),
        }]
      }),
    }
  })
  function measure(element: unknown) {
    if (windowed.value) virtualizer.value.measureElement(element instanceof HTMLElement ? element : null)
  }
  function scrollToKey(key: string) {
    if (!windowed.value) return
    const index = layout.value.keys.indexOf(key)
    if (index >= 0) virtualizer.value.scrollToIndex(index, { align: "start" })
  }
  return { visible, windowed, measure, scrollToKey }
}
