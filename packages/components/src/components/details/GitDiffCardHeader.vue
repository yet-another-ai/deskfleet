<script setup lang="ts">
import { ChevronRight, Copy, ExternalLink, FileDiff } from "@lucide/vue"
import { computed } from "vue"
import { useI18n } from "vue-i18n"
import type { GitFileChange } from "@deskfleet/protocol/git"
import { copyClipboardText } from "../common/ui-menu.ts"
import UiButton from "../common/UiButton.vue"
import UiCheckbox from "../common/UiCheckbox.vue"
import { diffStatBlocks, type DiffStatBlock } from "./git-diff-review.ts"

const props = defineProps<{
  change: GitFileChange
  repositoryId: string
  expanded: boolean
  viewed: boolean
}>()
const emit = defineEmits<{ toggle: []; "update:viewed": [value: boolean]; view: [] }>()
const { t } = useI18n()

const blocks = computed(() => diffStatBlocks(props.change.additions, props.change.deletions))
const blockClass: Record<DiffStatBlock, string> = {
  addition: "bg-ui-success",
  deletion: "bg-ui-danger",
  neutral: "bg-ui-border-strong",
}
const diffstatLabel = computed(() => t("panel.diffstat", {
  additions: props.change.additions ?? 0,
  deletions: props.change.deletions ?? 0,
}))

function copyPath(): void {
  copyClipboardText(props.change.path)
}
</script>

<template>
  <header class="sticky top-0 z-10 flex min-h-10 items-center gap-0.5 border-b border-ui-border bg-ui-surface px-2 py-1.5" data-git-diff-header>
    <button
      type="button"
      class="group flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 rounded-md px-1 py-1 text-left ui-motion hover:bg-ui-hover focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ui-accent"
      :aria-expanded="expanded"
      :aria-label="t(expanded ? 'panel.collapseFileDiff' : 'panel.expandFileDiff', { path: change.path })"
      :title="change.previousPath ? `${change.previousPath} → ${change.path}` : change.path"
      :data-git-path="change.path"
      :data-git-kind="change.kind"
      :data-git-repository="repositoryId"
      @click="emit('toggle')"
    >
      <ChevronRight :size="14" :stroke-width="1.75" class="shrink-0 text-ui-text-muted ui-motion" :class="expanded && 'rotate-90'" aria-hidden="true" />
      <FileDiff :size="14" :stroke-width="1.75" class="shrink-0 text-ui-text-muted" aria-hidden="true" />
      <span class="min-w-0 flex-1 truncate font-mono text-[12px]">
        <template v-if="change.previousPath">
          <span class="text-ui-text-muted">{{ change.previousPath }}</span>
          <span class="mx-1 text-ui-text-faint" aria-hidden="true">→</span>
          <span class="font-medium text-ui-text">{{ change.path }}</span>
        </template>
        <span v-else class="font-medium text-ui-text">{{ change.path }}</span>
      </span>
      <span class="flex shrink-0 items-center gap-0.5" :aria-label="diffstatLabel" :title="diffstatLabel" data-git-diffstat>
        <span v-for="(block, index) in blocks" :key="index" class="size-2 rounded-[2px]" :class="blockClass[block]" aria-hidden="true" />
      </span>
      <span class="shrink-0 whitespace-nowrap font-mono text-[11px]">
        <span v-if="change.additions" class="text-ui-success">+{{ change.additions }}</span>
        <span v-if="change.deletions" class="ml-1 text-ui-danger">−{{ change.deletions }}</span>
      </span>
    </button>
    <span class="flex shrink-0 items-center gap-1 text-[11px] text-ui-text-muted" data-git-viewed-control>
      <UiCheckbox
        :model-value="viewed"
        :aria-label="t('panel.viewed')"
        data-git-viewed-checkbox
        @update:model-value="emit('update:viewed', $event)"
      />
      <button
        type="button"
        class="cursor-pointer border-0 bg-transparent p-0 text-[11px] text-ui-text-muted ui-motion hover:text-ui-text focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ui-accent"
        :aria-label="t('panel.viewed')"
        @click="emit('update:viewed', !viewed)"
      >{{ t("panel.viewed") }}</button>
    </span>
    <UiButton variant="ghost" size="icon" :label="t('contextMenu.copyPath')" data-git-action="copy-path" @click="copyPath">
      <Copy :size="14" :stroke-width="1.75" aria-hidden="true" />
    </UiButton>
    <UiButton variant="ghost" size="icon" :label="t('panel.viewFile')" data-git-action="view-file" @click="emit('view')">
      <ExternalLink :size="14" :stroke-width="1.75" aria-hidden="true" />
    </UiButton>
  </header>
</template>
