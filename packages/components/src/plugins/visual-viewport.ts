import { useEventListener } from "@vueuse/core"
import type { Plugin } from "vue"

const KEYBOARD_MIN_INSET_PX = 120

/** Keep application chrome above the soft keyboard when only the visual viewport resizes. */
export const visualViewportSizing: Plugin = app => {
  const viewport = window.visualViewport
  if (!viewport) return
  const root = document.documentElement
  const style = root.style
  const update = () => {
    const visibleHeight = viewport.height * viewport.scale
    // Normalize pinch zoom so magnification does not resize the terminal grid.
    style.setProperty("--app-viewport-height", `${visibleHeight}px`)
    // Mobile browsers can pan to the focused textarea while opening the keyboard.
    style.setProperty("--app-viewport-top", `${viewport.scale === 1 ? viewport.offsetTop : 0}px`)
    if (window.innerHeight - visibleHeight > KEYBOARD_MIN_INSET_PX) root.dataset.visualKeyboardOpen = "true"
    else delete root.dataset.visualKeyboardOpen
  }
  const stop = useEventListener(viewport, ["resize", "scroll"], update, { passive: true })
  update()
  app.onUnmount(() => {
    stop()
    style.removeProperty("--app-viewport-height")
    style.removeProperty("--app-viewport-top")
    delete root.dataset.visualKeyboardOpen
  })
}
