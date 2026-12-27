import { measureElement, observeElementRect, type Rect, type Virtualizer } from "@tanstack/vue-virtual"

/** Dockview hides groups and detaches inactive tabs. Neither transition means
 * the list shrank to zero and needs to fall back to its initial rows. */
export function panelMeasurements<Row extends HTMLElement>(selector: string, remember?: (row: Row, height: number) => void) {
  return {
    observeElementRect(instance: Virtualizer<HTMLElement, Row>, notify: (rect: Rect) => void) {
      let hidden = false
      return observeElementRect(instance, rect => {
        if (!rect.height) {
          hidden = true
          return
        }
        if (hidden) {
          hidden = false
          // TanStack stops observing detached rows. Restoring the same size
          // may not trigger a render to register their Vue refs again.
          instance.scrollElement?.querySelectorAll<Row>(selector).forEach(instance.measureElement)
        }
        notify(rect)
      })
    },
    measureElement(row: Row, entry: ResizeObserverEntry | undefined, instance: Virtualizer<HTMLElement, Row>) {
      const height = measureElement(row, entry, instance)
      if (!height && !instance.scrollElement?.clientHeight) {
        const index = instance.indexFromElement(row)
        return instance.itemSizeCache.get(instance.options.getItemKey(index)) ?? instance.options.estimateSize(index)
      }
      // Before first layout a ref may receive the cached estimate above.
      if (height && instance.scrollRect?.height) remember?.(row, height)
      return height
    },
  }
}
