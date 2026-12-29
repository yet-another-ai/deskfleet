<script lang="ts">
/** Shared across nested UiDialog instances so unlocks cannot race a newer modal. */
let modalLockCount = 0
let unlockGeneration = 0
</script>

<script setup lang="ts">
import SpringSurface from "./SpringSurface.ts"
import { DialogContent, DialogOverlay, DialogPortal, DialogRoot, DialogTitle } from "reka-ui"
import { nextTick, onBeforeUnmount, ref, watch } from "vue"
import { useSpring } from "../../composables/useSpring.ts"
import { isImeKeyEvent } from "../../services/ime.ts"

defineOptions({ inheritAttrs: false })
const props = defineProps<{ preventClose?: boolean; title?: string; described?: boolean }>()
const open = defineModel<boolean>("open", { default: true })
/** Emitted after the exit settles; callers can then remove their dialog data. */
const emit = defineEmits<{ close: []; openAutoFocus: [event: Event] }>()
const motion = useSpring(0, { positionThreshold: 0.001, velocityThreshold: 0.005 })
const progress = motion.position
const present = ref(false)
let opener: HTMLElement | null = null
let holdsModalLock = false

function unlockBodyChrome(): void {
  if (document.body.style.pointerEvents === "none") document.body.style.pointerEvents = ""
}

function releaseModalLock(): void {
  if (!holdsModalLock) return
  modalLockCount = Math.max(0, modalLockCount - 1)
  holdsModalLock = false
}

function scheduleUnlock(): void {
  const generation = ++unlockGeneration
  void nextTick(() => {
    // Live count catches another dialog that opened after this close was scheduled.
    if (generation !== unlockGeneration || modalLockCount > 0) return
    unlockBodyChrome()
    // Reka may re-apply the lock in the same frame as the open transition.
    requestAnimationFrame(() => {
      if (generation !== unlockGeneration || modalLockCount > 0) return
      unlockBodyChrome()
    })
  })
}

watch(open, (value, wasOpen) => {
  if (value) {
    // Invalidate every pending unlock, including ones from other dialog instances.
    unlockGeneration++
    if (!wasOpen && !holdsModalLock) {
      modalLockCount++
      holdsModalLock = true
    }
    // Reversing an exit keeps the original outside focus destination.
    if (!present.value) opener = document.activeElement instanceof HTMLElement ? document.activeElement : null
    present.value = true
  } else if (present.value) {
    releaseModalLock()
    scheduleUnlock()
  }
  motion.setTarget(value ? 1 : 0)
}, { immediate: true, flush: "sync" })
watch([open, motion.isActive], ([value, active]) => {
  if (value || active || !present.value) return
  present.value = false
  emit("close")
})

onBeforeUnmount(() => {
  if (!holdsModalLock) return
  releaseModalLock()
  scheduleUnlock()
})

// Completion handlers may close while their own pending flag is still true.
// User dismissal is guarded by changeOpen and disabled consumer controls.
function close(): void { open.value = false }
defineExpose({ close })

function changeOpen(value: boolean): void {
  if (!value && props.preventClose) return
  open.value = value
}
function restoreFocus(event: Event): void {
  event.preventDefault()
  if (opener?.isConnected) opener.focus()
}
function onEscapeKeyDown(event: KeyboardEvent): void {
  if (isImeKeyEvent(event) || !open.value || props.preventClose) event.preventDefault()
}
function onPointerDownOutside(event: Event): void {
  // Keep the exit fade non-interactive; allow backdrop dismiss for ordinary dialogs.
  if (props.preventClose || !open.value) event.preventDefault()
}
</script>

<template>
  <!-- Reka owns focus and dismissal until the visible spring exit completes. -->
  <DialogRoot :open="present" @update:open="changeOpen">
    <DialogPortal v-if="present">
      <DialogOverlay
        force-mount
        class="ui-dialog-overlay"
        :style="{ opacity: Math.max(0, Math.min(1, progress)), pointerEvents: open ? 'auto' : 'none' }"
      />
      <DialogContent :as="SpringSurface" motion="none" force-mount
        class="ui-dialog ui-dialog-content app-no-drag"
        v-bind="{ ...(!described && { 'aria-describedby': undefined }), ...$attrs }"
        :style="{ opacity: Math.max(0, Math.min(1, progress)), scale: 0.98 + 0.02 * progress, pointerEvents: open ? 'auto' : 'none' }"
        :inert="!open"
        @escape-key-down="onEscapeKeyDown"
        @pointer-down-outside="onPointerDownOutside"
        @open-auto-focus="emit('openAutoFocus', $event)"
        @close-auto-focus="restoreFocus"
      >
        <DialogTitle v-if="title" class="sr-only">{{ title }}</DialogTitle>
        <slot :close="close" />
      </DialogContent>
    </DialogPortal>
  </DialogRoot>
</template>
