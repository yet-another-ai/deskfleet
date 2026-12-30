<script setup lang="ts">
import { ContextMenuContent, ContextMenuPortal, ContextMenuRoot, ContextMenuTrigger } from "reka-ui"
import { useEventListener } from "@vueuse/core"
import { computed, defineComponent, onScopeDispose, onUnmounted, provide, ref, useSlots, useTemplateRef, watch } from "vue"
import SpringSurface from "./SpringSurface.ts"
import UiScrollArea from "./UiScrollArea.vue"
import { claimActiveContextMenu, uiMenuKey } from "./ui-menu.ts"

export interface ContextMenuPoint { x: number; y: number }

const props = withDefaults(defineProps<{
  label: string; disabled?: boolean; menuClass?: string; triggerClass?: string; scrollable?: boolean
  touchLongPress?: boolean; preventOutsideDismiss?: boolean
  beforeOpen?: (event: Event) => boolean | void; closeAutoFocus?: (event: Event) => void
  portalTo?: string | HTMLElement
}>(), { menuClass: "w-48", touchLongPress: true })

const slots = useSlots()
const trigger = useTemplateRef<InstanceType<typeof ContextMenuTrigger>>("trigger")
const open = ref(false)
const cursor = ref<ContextMenuPoint>()
const openingDialog = ref(false)
let cancelNextOpen = false
let closingForAnotherMenu = false
let releaseActiveMenu: (() => void) | undefined

// Reka's `useForwardProps` drops keys whose initial value is `undefined`; returning `null`
// keeps `reference` subscribed while still letting `PopperContent` fall back to Reka's anchor.
const pointerReference = computed(() => {
  if (!cursor.value) return null as unknown as undefined
  const { x, y } = cursor.value
  return { getBoundingClientRect: () => ({ width: 0, height: 0, top: y, right: x, bottom: y, left: x, x, y, toJSON: () => ({}) }) }
})

// Keep `cursor` pinned until Presence unmounts so the closing exit animation stays anchored.
const ContentLifecycle = defineComponent({
  setup() {
    onUnmounted(() => { if (!open.value) cursor.value = undefined })
    return () => null
  },
})

watch(open, value => {
  if (value) {
    closingForAnotherMenu = false
    releaseActiveMenu = claimActiveContextMenu(() => { closingForAnotherMenu = true; open.value = false })
  } else {
    releaseActiveMenu?.()
    releaseActiveMenu = undefined
  }
})
onScopeDispose(() => releaseActiveMenu?.())
useEventListener(window, "blur", () => { if (open.value) open.value = false })

const canOpen = computed(() => !props.disabled && !!slots.menu)

function handleUpdateOpen(value: boolean): void {
  if (value && (cancelNextOpen || !canOpen.value)) { cancelNextOpen = false; open.value = false; return }
  cancelNextOpen = false
  if (value) {
    cursor.value = undefined
    openingDialog.value = false
  }
  open.value = value
}

function isTouchContextMenu(event: MouseEvent): boolean {
  if ("pointerType" in event && (event as PointerEvent).pointerType === "touch") return true
  const caps = (event as MouseEvent & { sourceCapabilities?: { firesTouchEvents?: boolean } }).sourceCapabilities
  return caps?.firesTouchEvents === true
}

// Open synchronously on `contextmenu` so native Electron and WebKit menus cannot win before Reka's async handler.
function handleContextMenu(event: MouseEvent): void {
  if (event.defaultPrevented) { cancelNextOpen = true; return }
  if (!props.touchLongPress && isTouchContextMenu(event)) { cancelNextOpen = true; return }
  if (props.beforeOpen?.(event) === false || !canOpen.value) { cancelNextOpen = true; return }
  cancelNextOpen = false
  event.preventDefault()
  cursor.value = { x: event.clientX, y: event.clientY }
  open.value = true
}

function handleKeydown(event: KeyboardEvent): void {
  if (event.defaultPrevented) { cancelNextOpen = true; return }
  if (event.key !== "ContextMenu" && !(event.shiftKey && event.key === "F10")) return
  if (props.beforeOpen?.(event) === false || !canOpen.value) return
  cancelNextOpen = false
  event.preventDefault()
  cursor.value = undefined
  open.value = true
}

function openActions(event?: Event): void {
  if ((event && props.beforeOpen?.(event) === false) || !canOpen.value) return
  cancelNextOpen = false
  event?.stopPropagation()
  const rect = event?.currentTarget instanceof HTMLElement ? event.currentTarget.getBoundingClientRect() : undefined
  cursor.value = rect && (rect.width > 0 || rect.height > 0) ? { x: rect.right, y: rect.bottom } : undefined
  open.value = true
}

function close(): void { open.value = false }
function focusTrigger(): void { (trigger.value?.$el as HTMLElement | undefined)?.querySelector<HTMLElement>("a, button")?.focus() }
function openDialog(show?: () => void): void {
  openingDialog.value = true
  open.value = false
  focusTrigger()
  show?.()
}

function handleCloseAutoFocus(event: Event): void {
  if (openingDialog.value) { openingDialog.value = false; event.preventDefault(); return }
  if (closingForAnotherMenu) { closingForAnotherMenu = false; event.preventDefault(); return }
  if (props.closeAutoFocus) { props.closeAutoFocus(event); return }
  event.preventDefault()
  if (!props.preventOutsideDismiss) focusTrigger()
}

provide(uiMenuKey, { openDialog, close })
defineExpose({ open, cursor, pointerReference, openAtElement: openActions, focusTrigger, openDialog, close })
</script>

<template>
  <ContextMenuRoot :open="open" :modal="false" @update:open="handleUpdateOpen">
    <ContextMenuTrigger ref="trigger" as="div" :disabled="!touchLongPress || !canOpen"
      :class="[touchLongPress && 'ui-context-trigger', triggerClass]"
      :style="touchLongPress ? undefined : '-webkit-touch-callout: default'"
      @contextmenu="handleContextMenu" @keydown="handleKeydown"
    >
      <slot :open-actions="openActions" :close="close" />
    </ContextMenuTrigger>
    <ContextMenuPortal :to="portalTo">
      <ContextMenuContent :as="SpringSurface" :reference="pointerReference" :aria-label="label" :collision-padding="8"
        class="ui-menu z-50 flex flex-col" :class="[scrollable && 'max-h-[var(--reka-popper-available-height)] overflow-hidden p-0', menuClass]" loop
        @close-auto-focus="handleCloseAutoFocus" @interact-outside="preventOutsideDismiss && $event.preventDefault()"
      >
        <ContentLifecycle />
        <UiScrollArea v-if="scrollable" :focusable="false" fade-size="sm" class="min-h-0 flex-auto" content-class="p-1">
          <slot name="menu" :close="close" :open-dialog="openDialog" />
        </UiScrollArea>
        <slot v-else name="menu" :close="close" :open-dialog="openDialog" />
      </ContextMenuContent>
    </ContextMenuPortal>
  </ContextMenuRoot>
</template>
