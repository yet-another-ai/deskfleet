import { computed, ref, watch } from "vue"

export interface ContextMenuPoint {
  x: number
  y: number
}

/**
 * Open Reka context menus synchronously on `contextmenu` so native Electron and WebKit
 * menus cannot win before Reka's async handler calls `preventDefault()`.
 * When opened via Reka's touch long-press or keyboard, `pointerReference` stays undefined
 * so Reka falls back to its own touch/trigger anchor.
 */
export function useContextMenuAnchor() {
  const open = ref(false)
  const cursor = ref<ContextMenuPoint>()

  // Reka's `useForwardProps` drops keys whose initial value is `undefined`, preventing
  // `MenuContent` from ever subscribing to later `reference` updates. Returning `null`
  // keeps the prop forwarded while still letting `PopperContent` (`props.reference ?? anchor`)
  // fall back to Reka's own touch/trigger anchor.
  const pointerReference = computed(() => {
    if (!cursor.value) return null as unknown as undefined
    const { x, y } = cursor.value
    return {
      getBoundingClientRect: () => ({
        width: 0,
        height: 0,
        top: y,
        right: x,
        bottom: y,
        left: x,
        x,
        y,
        toJSON: () => ({}),
      }),
    }
  })

  watch(open, value => { if (!value) cursor.value = undefined })

  function openMenu(event: Event): void {
    event.preventDefault()
    cursor.value = event instanceof MouseEvent ? { x: event.clientX, y: event.clientY } : undefined
    open.value = true
  }

  function openAtElement(event?: Event): void {
    event?.stopPropagation()
    const target = event?.currentTarget instanceof HTMLElement ? event.currentTarget : undefined
    if (target) {
      const rect = target.getBoundingClientRect()
      cursor.value = rect.width > 0 || rect.height > 0 ? { x: rect.right, y: rect.bottom } : undefined
    } else {
      cursor.value = undefined
    }
    open.value = true
  }

  function keyboardOpen(event: KeyboardEvent): void {
    if (event.key !== "ContextMenu" && !(event.shiftKey && event.key === "F10")) return
    openMenu(event)
  }

  return { open, cursor, pointerReference, openMenu, openAtElement, keyboardOpen }
}
