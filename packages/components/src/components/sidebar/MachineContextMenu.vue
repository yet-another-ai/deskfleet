<script setup lang="ts">
import SpringSurface from "../common/SpringSurface.ts"
import { Eye, EyeOff } from "@lucide/vue"
import { ContextMenuContent, ContextMenuItem, ContextMenuPortal, ContextMenuRoot, ContextMenuTrigger } from "reka-ui"
import { useTemplateRef } from "vue"
import { useI18n } from "vue-i18n"
import { useContextMenuAnchor } from "../../composables/useContextMenuAnchor.ts"

const props = defineProps<{
  machineId: string
  name: string
  showingHidden: boolean
  hasHiddenWorkspaces: boolean
}>()
const emit = defineEmits<{ toggleHidden: [] }>()
const { t } = useI18n()
const row = useTemplateRef<HTMLElement>("row")
const { open, cursor, pointerReference, openMenu, keyboardOpen } = useContextMenuAnchor()

function focusRow(): void {
  row.value?.querySelector<HTMLElement>("button, a")?.focus()
}
function closeFocus(event: Event): void {
  event.preventDefault()
  focusRow()
}
function toggleHidden(): void {
  if (!props.showingHidden && !props.hasHiddenWorkspaces) return
  open.value = false
  emit("toggleHidden")
}

defineExpose({ cursor, pointerReference })
</script>

<template>
  <ContextMenuRoot v-model:open="open" :modal="false">
    <ContextMenuTrigger as="div" class="ui-context-trigger" @contextmenu="openMenu" @keydown="keyboardOpen">
      <div ref="row">
        <slot />
      </div>
    </ContextMenuTrigger>
    <ContextMenuPortal>
      <ContextMenuContent :as="SpringSurface" :reference="pointerReference" :aria-label="name" :collision-padding="8" class="ui-menu z-50 flex min-w-48 flex-col" loop @close-auto-focus="closeFocus">
        <ContextMenuItem
          as="button"
          type="button"
          class="ui-menu-item whitespace-nowrap"
          data-machine-action="toggle-hidden-workspaces"
          :data-machine-id="machineId"
          :disabled="!showingHidden && !hasHiddenWorkspaces"
          @select="toggleHidden"
        >
          <component :is="showingHidden ? EyeOff : Eye" :size="14" aria-hidden="true" />
          {{ t(showingHidden ? "machine.hideHiddenWorkspaces" : "machine.showHiddenWorkspaces") }}
        </ContextMenuItem>
      </ContextMenuContent>
    </ContextMenuPortal>
  </ContextMenuRoot>
</template>
