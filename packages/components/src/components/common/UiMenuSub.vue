<script setup lang="ts">
import { ChevronRight, LoaderCircle } from "@lucide/vue"
import { DropdownMenuPortal, DropdownMenuSub, DropdownMenuSubContent, DropdownMenuSubTrigger } from "reka-ui"
import SpringSurface from "./SpringSurface.ts"
import UiScrollArea from "./UiScrollArea.vue"

defineOptions({ inheritAttrs: false })
withDefaults(defineProps<{
  label: string; description?: string; summary?: string; summaryClass?: string; loading?: boolean; disabled?: boolean; title?: string
  open?: boolean; scrollable?: boolean; contentClass?: string; scrollContentClass?: string; contentAttrs?: Record<string, unknown>
}>(), {
  open: undefined, scrollable: true, scrollContentClass: "p-1",
  contentClass: "max-h-[min(20rem,var(--reka-popper-available-height))] min-w-48 max-w-[min(20rem,calc(100vw-16px))]",
})
const emit = defineEmits<{ "update:open": [value: boolean] }>()
</script>

<template>
  <DropdownMenuSub :open="open" @update:open="emit('update:open', $event)">
    <DropdownMenuSubTrigger as="button" type="button" :disabled="disabled" :title="title" class="ui-menu-item gap-3 focus:outline-none" :class="open && 'bg-ui-hover'" v-bind="$attrs">
      <span v-if="description" class="min-w-0 flex-1 text-left">
        <span class="block">{{ label }}</span>
        <span class="mt-0.5 block whitespace-normal text-xs text-ui-text-muted">{{ description }}</span>
      </span>
      <span v-else :class="summary !== undefined || $slots.summary ? 'shrink-0' : 'flex-1 text-left'">{{ label }}</span>
      <slot name="summary"><span v-if="summary !== undefined" class="ml-auto truncate text-ui-text-muted" :class="summaryClass">{{ summary }}</span></slot>
      <slot name="trailing"><LoaderCircle v-if="loading" :size="13" class="shrink-0 animate-spin text-ui-text-muted" aria-hidden="true" /></slot>
      <ChevronRight :size="14" class="shrink-0 text-ui-text-faint" aria-hidden="true" />
    </DropdownMenuSubTrigger>
    <DropdownMenuPortal>
      <DropdownMenuSubContent :as="SpringSurface" :aria-label="label" :side-offset="4" :collision-padding="8" class="ui-menu z-50 flex flex-col" :class="[scrollable && 'overflow-hidden p-0', contentClass]" v-bind="contentAttrs" loop>
        <UiScrollArea v-if="scrollable" :focusable="false" fade-size="sm" class="min-h-0 flex-auto" :content-class="scrollContentClass"><slot /></UiScrollArea>
        <slot v-else />
      </DropdownMenuSubContent>
    </DropdownMenuPortal>
  </DropdownMenuSub>
</template>
