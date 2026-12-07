import { useEventListener } from "@vueuse/core"
import { computed, ref, shallowRef, toValue, watch, type ComputedRef, type MaybeRefOrGetter } from "vue"

export interface UseDropZoneOptions<T = undefined> {
  enabled?: MaybeRefOrGetter<boolean>
  disabled?: MaybeRefOrGetter<boolean>
  accept?: (transfer: DataTransfer) => boolean
  resolveTarget?: (event: DragEvent) => T | undefined
  onDrop?: (transfer: DataTransfer, dropTarget: T | undefined, event: DragEvent) => void
}

export interface UseDropZoneReturn<T = undefined> {
  isOverDropZone: ComputedRef<boolean>
  dropTarget: ComputedRef<T | undefined>
}

const defaultAccept = (transfer: DataTransfer): boolean => transfer.types.includes("Files")

/**
 * Dockview-safe drop zone composable.
 *
 * Unlike `@vueuse/core`'s `useDropZone` (which forces `dropEffect = "none"` on non-matching
 * drags and intercepts all drags unconditionally in WebKit), unhandled drags such as
 * Dockview's move-only tab drags are left untouched for parent/window drop targets.
 */
export function useDropZone<T = undefined>(
  target: MaybeRefOrGetter<HTMLElement | null | undefined>,
  options: UseDropZoneOptions<T> = {},
): UseDropZoneReturn<T> {
  const dragDepth = ref(0)
  const currentTarget = shallowRef<T | undefined>()
  const accept = options.accept ?? defaultAccept
  const isActive = () => toValue(options.enabled ?? true) && !toValue(options.disabled)

  function reset(): void {
    dragDepth.value = 0
    currentTarget.value = undefined
  }

  const isOverDropZone = computed(() => isActive() && dragDepth.value > 0)
  const dropTarget = computed<T | undefined>(() => isOverDropZone.value ? currentTarget.value : undefined)

  watch([() => toValue(target), isActive], ([element, active]) => {
    if (!element || !active) reset()
  })

  useEventListener(target, ["dragenter", "dragover", "dragleave", "drop"], event => {
    if (!toValue(options.enabled ?? true)) return
    const transfer = event.dataTransfer
    if (!transfer || !accept(transfer)) return

    event.preventDefault()
    if (toValue(options.disabled)) {
      transfer.dropEffect = "none"
      reset()
      return
    }

    transfer.dropEffect = "copy"
    if (event.type === "dragenter") {
      dragDepth.value += 1
      currentTarget.value = options.resolveTarget?.(event)
    } else if (event.type === "dragover") {
      if (dragDepth.value === 0) dragDepth.value = 1
      currentTarget.value = options.resolveTarget?.(event)
    } else if (event.type === "dragleave") {
      dragDepth.value = Math.max(0, dragDepth.value - 1)
      if (dragDepth.value === 0) currentTarget.value = undefined
    } else if (event.type === "drop") {
      const resolved = options.resolveTarget ? (options.resolveTarget(event) ?? currentTarget.value) : undefined
      reset()
      options.onDrop?.(transfer, resolved, event)
    }
  })

  return { isOverDropZone, dropTarget }
}
