<script setup lang="ts">
import { DropdownMenuContent, DropdownMenuPortal, DropdownMenuRoot, DropdownMenuTrigger } from "reka-ui"
import { computed, provide, ref, useTemplateRef } from "vue"
import SpringSurface from "./SpringSurface.ts"
import UiButton from "./UiButton.vue"
import UiScrollArea from "./UiScrollArea.vue"
import { uiMenuKey } from "./ui-menu.ts"

const props = withDefaults(defineProps<{
  label: string; menuLabel?: string; title?: string; disabled?: boolean
  triggerVariant?: "button" | "icon" | "row"; triggerClass?: string; triggerAttrs?: Record<string, unknown>
  side?: "top" | "bottom" | "left" | "right"; align?: "start" | "center" | "end"; sideOffset?: number
  menuClass?: string; contentAttrs?: Record<string, unknown>; scrollable?: boolean
  portalDisabled?: boolean; preventOutsideDismiss?: boolean
  closeAutoFocus?: (event: Event) => void
}>(), { triggerVariant: "button", side: "bottom", align: "start", sideOffset: 4, menuClass: "min-w-48" })

const open = defineModel<boolean>("open", { default: false })
const triggerHost = useTemplateRef<HTMLElement>("triggerHost")
const content = useTemplateRef<InstanceType<typeof DropdownMenuContent>>("content")
const openingDialog = ref(false)
const contentElement = computed(() => content.value?.$el instanceof HTMLElement ? content.value.$el : undefined)

function focusTrigger(): void { triggerHost.value?.querySelector<HTMLElement>("button, a")?.focus() }
function changeOpen(value: boolean): void { open.value = value; if (value) openingDialog.value = false }
function close(): void { open.value = false }
function openDialog(show?: () => void): void {
  // A menu item disappears on selection. Let the dialog capture its durable trigger.
  openingDialog.value = true
  open.value = false
  focusTrigger()
  show?.()
}

function onCloseAutoFocus(event: Event): void {
  if (openingDialog.value || props.preventOutsideDismiss) { event.preventDefault(); return }
  props.closeAutoFocus?.(event)
}

provide(uiMenuKey, { openDialog, close })
defineExpose({ open, close, openDialog, focusTrigger, contentElement })
</script>

<template>
  <DropdownMenuRoot :open="open" :modal="false" @update:open="changeOpen">
    <span ref="triggerHost" class="contents">
      <slot v-if="$slots['trigger-root']" name="trigger-root" :Trigger="DropdownMenuTrigger" />
      <DropdownMenuTrigger v-else-if="triggerVariant === 'icon'" :as="UiButton" variant="ghost" size="icon" :class="triggerClass" :label="label" :disabled="disabled" v-bind="triggerAttrs" @pointerdown.prevent>
        <slot name="trigger" />
      </DropdownMenuTrigger>
      <DropdownMenuTrigger v-else type="button" :aria-label="label" :title="title" :disabled="disabled" v-bind="triggerAttrs"
        :class="[triggerVariant === 'row' && 'app-no-drag flex w-full min-w-0 cursor-pointer items-center gap-2 rounded-lg px-2.5 py-2 text-left text-[13px] ui-motion hover:bg-ui-hover disabled:cursor-default disabled:op-50', triggerClass]"
        @pointerdown.prevent
      >
        <slot name="trigger" />
      </DropdownMenuTrigger>
    </span>
    <DropdownMenuPortal v-if="!portalDisabled">
      <DropdownMenuContent ref="content" :as="SpringSurface" :aria-label="menuLabel ?? label" :side="side" :align="align" :side-offset="sideOffset" :collision-padding="8"
        class="ui-menu z-50 flex flex-col" :class="[scrollable && 'max-h-[var(--reka-popper-available-height)] overflow-hidden p-0', menuClass]" v-bind="contentAttrs" loop
        @close-auto-focus="onCloseAutoFocus"
        @interact-outside="(openingDialog || preventOutsideDismiss) && $event.preventDefault()"
      >
        <UiScrollArea v-if="scrollable" :focusable="false" fade-size="sm" class="min-h-0 flex-auto" content-class="p-1">
          <slot :close="close" :open-dialog="openDialog" />
        </UiScrollArea>
        <slot v-else :close="close" :open-dialog="openDialog" />
      </DropdownMenuContent>
    </DropdownMenuPortal>
  </DropdownMenuRoot>
</template>
