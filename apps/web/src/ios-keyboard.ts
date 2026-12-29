import type { PluginListenerHandle } from "@capacitor/core"
import type { KeyboardInfo } from "@capacitor/keyboard"

export interface IosKeyboardPlugin {
  addListener(eventName: "keyboardWillShow", listenerFunc: (info: KeyboardInfo) => void): Promise<PluginListenerHandle>
  addListener(eventName: "keyboardDidShow", listenerFunc: (info: KeyboardInfo) => void): Promise<PluginListenerHandle>
  addListener(eventName: "keyboardWillHide", listenerFunc: () => void): Promise<PluginListenerHandle>
  addListener(eventName: "keyboardDidHide", listenerFunc: () => void): Promise<PluginListenerHandle>
}

const ANIMATION_FALLBACK_MS = 350

/**
 * Sync `#root` height with iOS keyboard transitions from `keyboardWillShow` /
 * `keyboardWillHide` so the composer moves with the keyboard instead of
 * waiting for `@capacitor/keyboard`'s delayed native frame resize.
 */
export function syncIosKeyboardInset(
  keyboard: IosKeyboardPlugin,
  root: HTMLElement = document.documentElement,
): () => void {
  let animationTimer: ReturnType<typeof setTimeout> | undefined
  let disposed = false
  const handles: Promise<PluginListenerHandle>[] = []

  const clearAnimating = () => {
    if (animationTimer !== undefined) {
      clearTimeout(animationTimer)
      animationTimer = undefined
    }
    delete root.dataset.keyboardAnimating
  }

  const startAnimating = () => {
    clearAnimating()
    root.dataset.keyboardAnimating = "true"
    animationTimer = setTimeout(clearAnimating, ANIMATION_FALLBACK_MS)
  }

  const applyInset = (rawHeight: number, animate: boolean) => {
    const height = Math.max(0, Math.round(rawHeight))
    const wasOpen = root.dataset.keyboardOpen === "true"
    if (animate && (height > 0 || wasOpen)) {
      startAnimating()
    } else if (!animate) {
      clearAnimating()
    }
    if (height > 0) {
      root.dataset.keyboardOpen = "true"
      root.style.setProperty("--app-keyboard-inset", `${height}px`)
      // keyboardWillShow fires before visualViewport shrinks; write an interim
      // --app-viewport-height so #root can animate without later double-subtracting inset.
      const viewport = typeof window !== "undefined" ? window.visualViewport : null
      const layoutHeight = typeof window !== "undefined" ? window.innerHeight : 0
      const visible = viewport ? Math.round(viewport.height * viewport.scale) : layoutHeight
      if (layoutHeight > 0 && visible >= layoutHeight - 8) {
        root.style.setProperty("--app-viewport-height", `${Math.max(0, layoutHeight - height)}px`)
      }
    } else {
      delete root.dataset.keyboardOpen
      root.style.setProperty("--app-keyboard-inset", "0px")
      // Expand early while visualViewport may still report the shrunk height.
      if (typeof window !== "undefined" && window.innerHeight > 0) {
        root.style.setProperty("--app-viewport-height", `${window.innerHeight}px`)
      }
    }
  }

  handles.push(
    keyboard.addListener("keyboardWillShow", info => {
      if (!disposed) applyInset(info.keyboardHeight, true)
    }),
    keyboard.addListener("keyboardDidShow", info => {
      if (!disposed) applyInset(info.keyboardHeight, false)
    }),
    keyboard.addListener("keyboardWillHide", () => {
      if (!disposed) applyInset(0, true)
    }),
    keyboard.addListener("keyboardDidHide", () => {
      if (!disposed) applyInset(0, false)
    }),
  )

  return () => {
    disposed = true
    clearAnimating()
    delete root.dataset.keyboardOpen
    root.style.removeProperty("--app-keyboard-inset")
    for (const handle of handles) {
      void handle.then(listener => listener.remove()).catch(() => {})
    }
  }
}
