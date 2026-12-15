<script setup lang="ts">
import { DropdownMenuItem } from "reka-ui"
import { inject, type Component } from "vue"
import { uiMenuKey } from "./ui-menu.ts"

const props = defineProps<{ icon?: Component; inset?: boolean; description?: string; danger?: boolean; disabled?: boolean; opensDialog?: boolean; preventClose?: boolean }>()
const emit = defineEmits<{ select: [event: Event] }>()
const menu = inject(uiMenuKey, undefined)

function handleSelect(event: Event): void {
  if (props.disabled) { event.preventDefault(); return }
  if (props.opensDialog && menu) { event.preventDefault(); menu.openDialog(() => emit("select", event)); return }
  if (props.preventClose) event.preventDefault()
  emit("select", event)
}
</script>

<template>
  <DropdownMenuItem as="button" type="button" class="ui-menu-item" :class="danger && 'text-ui-danger'" :disabled="disabled" @select="handleSelect">
    <slot name="icon">
      <component :is="icon" v-if="icon" :size="14" aria-hidden="true" />
      <span v-else-if="inset" class="inline-block h-3.5 w-3.5 shrink-0" aria-hidden="true" />
    </slot>
    <span v-if="description" class="min-w-0 flex-1 text-left">
      <span class="block whitespace-normal"><slot /></span>
      <span class="mt-0.5 block whitespace-normal text-xs text-ui-text-muted">{{ description }}</span>
    </span>
    <slot v-else />
  </DropdownMenuItem>
</template>
