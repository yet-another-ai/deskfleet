<script setup lang="ts">
import { Check } from "@lucide/vue"
import { DropdownMenuCheckboxItem } from "reka-ui"

const props = withDefaults(defineProps<{ description?: string; disabled?: boolean; preventClose?: boolean }>(), { preventClose: true })
const checked = defineModel<boolean>("checked", { required: true })

function handleSelect(event: Event): void {
  if (props.disabled) { event.preventDefault(); return }
  if (props.preventClose) event.preventDefault()
  checked.value = !checked.value
}
</script>

<template>
  <DropdownMenuCheckboxItem as="button" type="button" :model-value="checked" :disabled="disabled" class="ui-menu-item gap-3 focus:outline-none" @select="handleSelect">
    <span class="min-w-0 flex-1 text-left">
      <span class="block"><slot /></span>
      <span v-if="description" class="mt-0.5 block whitespace-normal text-xs text-ui-text-muted">{{ description }}</span>
    </span>
    <span class="flex size-4 shrink-0 items-center justify-center rounded border border-ui-border" :class="checked && 'border-ui-accent bg-ui-accent text-white'">
      <Check v-if="checked" :size="12" aria-hidden="true" />
    </span>
  </DropdownMenuCheckboxItem>
</template>
