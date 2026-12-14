import { onScopeDispose, watch } from "vue"

/** One scrollable document lens that can report and restore a source line. */
export interface DocumentPane {
  readonly viewportElement: HTMLElement | null
  topLine(): number | undefined
  scrollToLine(line: number): void
}

/**
 * Keeps two lenses of the same document aligned. The pane the reader touched
 * drives; the other follows through an rAF write. Programmatic writes never
 * change the driver, so the panes cannot chase each other.
 */
export function useDocumentScrollSync(options: {
  enabled: () => boolean
  source: () => DocumentPane | undefined
  preview: () => DocumentPane | undefined
  onAnchor?: (line: number) => void
}): void {
  let detach = (): void => {}
  let driver: "source" | "preview" | null = null
  let applying = false
  let frame = 0
  let pending: (() => void) | undefined

  function schedule(task: () => void): void {
    pending = task
    if (frame) return
    frame = requestAnimationFrame(() => {
      frame = 0
      const run = pending
      pending = undefined
      run?.()
    })
  }

  function attach(): void {
    detach()
    driver = null
    if (!options.enabled()) return
    const source = options.source(), preview = options.preview()
    if (!source?.viewportElement || !preview?.viewportElement) return
    const listeners: (() => void)[] = []

    const bind = (kind: "source" | "preview", pane: DocumentPane, follower: DocumentPane) => {
      const element = pane.viewportElement!
      const claim = () => { driver = kind }
      const onScroll = () => {
        if (driver === null) driver = kind
        if (applying || driver !== kind) return
        const line = pane.topLine()
        if (line === undefined) return
        schedule(() => {
          applying = true
          follower.scrollToLine(line)
          options.onAnchor?.(line)
          requestAnimationFrame(() => { applying = false })
        })
      }
      element.addEventListener("wheel", claim, { passive: true })
      element.addEventListener("pointerdown", claim)
      element.addEventListener("keydown", claim)
      element.addEventListener("scroll", onScroll, { passive: true })
      listeners.push(() => {
        element.removeEventListener("wheel", claim)
        element.removeEventListener("pointerdown", claim)
        element.removeEventListener("keydown", claim)
        element.removeEventListener("scroll", onScroll)
      })
    }

    bind("source", source, preview)
    bind("preview", preview, source)
    detach = () => {
      for (const off of listeners.splice(0)) off()
      if (frame) { cancelAnimationFrame(frame); frame = 0 }
      pending = undefined
      applying = false
      driver = null
    }
  }

  watch([options.enabled, options.source, options.preview], attach, { immediate: true, flush: "post" })
  onScopeDispose(() => detach())
}
