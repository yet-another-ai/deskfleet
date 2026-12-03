<script setup lang="ts">
import { Check } from "@lucide/vue"
import { DropdownMenuRadioItem } from "reka-ui"
import type { Component } from "vue"

const props = defineProps<{ value: string; icon?: Component; description?: string; disabled?: boolean; disabledReason?: string; hideCheck?: boolean; preventClose?: boolean }>()
const emit = defineEmits<{ select: [event: Event] }>()

function handleSelect(event: Event): void {
  if (props.disabled || props.disabledReason) { event.preventDefault(); return }
  if (props.preventClose) event.preventDefault()
  emit("select", event)
}
</script>

<template>
  <DropdownMenuRadioItem v-slot="{ checked }" as="button" type="button" :value="value" :disabled="disabled || !!disabledReason" class="ui-menu-item focus:outline-none" @select="handleSelect">
    <slot name="icon"><component :is="icon" v-if="icon" :size="15" :stroke-width="1.75" class="shrink-0 text-ui-text-muted" aria-hidden="true" /></slot>
    <span class="min-w-0 flex-1 text-left">
      <span class="block" :class="description ? 'whitespace-normal' : 'truncate'"><slot /></span>
      <span v-if="description" class="mt-0.5 block whitespace-normal text-xs text-ui-text-muted">{{ description }}</span>
    </span>
    <span v-if="disabledReason" class="shrink-0 text-xs text-ui-text-muted">{{ disabledReason }}</span>
    <slot name="trailing" />
    <Check v-if="!hideCheck && checked" :size="15" :stroke-width="2" class="shrink-0" aria-hidden="true" />
  </DropdownMenuRadioItem>
</template>
