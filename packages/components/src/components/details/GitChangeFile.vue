<script setup lang="ts">
import { Check, ChevronRight, Copy, MessageSquare } from "@lucide/vue"
import { computed } from "vue"
import { useI18n } from "vue-i18n"
import type { GitFileChange, GitFileStatus } from "@deskfleet/protocol/git"
import UiContextMenu from "../common/UiContextMenu.vue"
import { copyClipboardText, UiMenuItem } from "../common/ui-menu.ts"

const props = defineProps<{
  change: GitFileChange
  repositoryId: string
  depth?: number
  showParent?: boolean
  selected: boolean
  disabled: boolean
  /** Card header: the button expands and collapses that file's diff. */
  disclosure?: boolean
  expanded?: boolean
  /** Tree row: review completion indicator. Undefined hides the viewed action. */
  viewed?: boolean
  commentCount?: number
}>()
const emit = defineEmits<{ select: []; toggleViewed: [] }>()
const { t } = useI18n()
const depth = computed(() => props.depth ?? 0)
const fileName = computed(() => {
  const index = props.change.path.lastIndexOf("/")
  return index < 0 ? props.change.path : props.change.path.slice(index + 1)
})
const parent = computed(() => {
  const index = props.change.path.lastIndexOf("/")
  return index < 0 ? "" : props.change.path.slice(0, index)
})
const statusLetter: Record<GitFileStatus, string> = {
  modified: "M", added: "A", deleted: "D", renamed: "R", copied: "C", untracked: "?", conflicted: "U", typeChanged: "T",
}
const statusColor: Record<GitFileStatus, string> = {
  modified: "text-ui-warning", added: "text-ui-success", deleted: "text-ui-danger", renamed: "text-ui-accent",
  copied: "text-ui-success", untracked: "text-ui-text-muted", conflicted: "text-ui-danger", typeChanged: "text-ui-warning",
}
</script>

<template>
  <UiContextMenu :label="change.path" menu-class="w-48">
    <button
      type="button"
      class="flex min-h-8 w-full cursor-pointer items-center gap-2 rounded-md py-1 pr-1.5 text-left text-[13px] ui-motion disabled:cursor-default"
      :class="selected ? 'ui-nav-active' : 'hover:bg-ui-hover'"
      :style="{ paddingLeft: `${6 + depth * 12}px` }"
      :aria-label="disclosure ? t(expanded ? 'panel.collapseFileDiff' : 'panel.expandFileDiff', { path: change.path }) : t('panel.openDiff', { path: change.path, kind: t(`panel.changeKind.${change.kind}`) })"
      :aria-expanded="disclosure ? !!expanded : undefined"
      :aria-current="selected ? 'true' : undefined"
      :title="change.previousPath ? `${change.previousPath} → ${change.path}` : change.path"
      :data-git-path="change.path"
      :data-git-kind="change.kind"
      :data-git-repository="repositoryId"
      :disabled="disabled"
      @click="emit('select')"
    >
      <ChevronRight v-if="disclosure" :size="14" :stroke-width="1.75" class="shrink-0 text-ui-text-muted ui-motion [.ui-nav-active_&]:text-current" :class="expanded && 'rotate-90'" aria-hidden="true" />
      <span class="min-w-0 flex-1 truncate">
        <span :class="change.status === 'deleted' && 'line-through op-70'">{{ fileName }}</span>
        <span v-if="showParent && parent" class="ml-1.5 text-xs text-ui-text-faint">{{ parent }}</span>
      </span>
      <span v-if="viewed" class="shrink-0 text-ui-success" :title="t('panel.viewed')" :aria-label="t('panel.viewed')" data-git-viewed><Check :size="13" :stroke-width="2" aria-hidden="true" /></span>
      <span v-if="commentCount" class="inline-flex shrink-0 items-center gap-0.5 text-ui-text-muted" :title="t('panel.comments', { count: commentCount })" data-git-comment-count>
        <MessageSquare :size="12" :stroke-width="1.75" aria-hidden="true" /><span class="font-mono text-[11px]">{{ commentCount }}</span>
      </span>
      <span class="shrink-0 font-mono text-[11px]">
        <span v-if="change.additions" class="text-ui-success">+{{ change.additions }}</span>
        <span v-if="change.deletions" class="ml-1 text-ui-danger">−{{ change.deletions }}</span>
      </span>
      <span class="w-3 shrink-0 text-center font-mono text-xs font-semibold" :class="statusColor[change.status]" :title="t(`panel.changeStatus.${change.status}`)">{{ statusLetter[change.status] }}</span>
    </button>
    <template #menu>
      <UiMenuItem v-if="viewed !== undefined" :icon="Check" data-git-file-action="toggle-viewed" @select="emit('toggleViewed')">{{ t(viewed ? "panel.markUnviewed" : "panel.markViewed") }}</UiMenuItem>
      <UiMenuItem :icon="Copy" data-git-file-action="copy-path" @select="copyClipboardText(change.path)">{{ t("contextMenu.copyPath") }}</UiMenuItem>
      <UiMenuItem v-if="change.previousPath" :icon="Copy" data-git-file-action="copy-previous-path" @select="copyClipboardText(change.previousPath)">{{ t("contextMenu.copyPreviousPath") }}</UiMenuItem>
    </template>
  </UiContextMenu>
</template>
