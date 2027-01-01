<script setup lang="ts">
import { Minus, Plus, Undo2 } from "@lucide/vue"
import { computed } from "vue"
import { useI18n } from "vue-i18n"
import type { GitFileChange, GitFileStatus } from "@deskfleet/protocol/git"
import UiButton from "../common/UiButton.vue"
import UiScrollArea from "../common/UiScrollArea.vue"
import { gitDiffCardKey } from "../details/git-diff-card.ts"

const props = defineProps<{
  repositoryId: string
  changes: readonly GitFileChange[]
  selectedKey?: string | null
  busy?: boolean
  disabled?: boolean
}>()

const emit = defineEmits<{
  stage: [paths: string[]]
  unstage: [paths: string[]]
  unstageAll: []
  discard: [change: GitFileChange]
  select: [change: GitFileChange]
}>()

const { t } = useI18n()

const conflicted = computed(() => props.changes.filter(item => item.status === "conflicted"))
const staged = computed(() => props.changes.filter(item => item.kind === "staged" && item.status !== "conflicted"))
const unstaged = computed(() => props.changes.filter(item => item.kind === "unstaged" && item.status !== "conflicted"))
const untracked = computed(() => props.changes.filter(item => item.kind === "untracked" && item.status !== "conflicted"))

const groups = computed(() => [
  { kind: "conflicted" as const, title: t("sourceControl.mergeConflicts"), items: conflicted.value },
  { kind: "staged" as const, title: t("panel.changeKind.staged"), items: staged.value },
  { kind: "unstaged" as const, title: t("panel.changeKind.unstaged"), items: unstaged.value },
  { kind: "untracked" as const, title: t("panel.changeKind.untracked"), items: untracked.value },
].filter(group => group.items.length > 0))

const statusLetter: Record<GitFileStatus, string> = {
  modified: "M", added: "A", deleted: "D", renamed: "R", copied: "C", untracked: "U", conflicted: "!", typeChanged: "T",
}
const statusColor: Record<GitFileStatus, string> = {
  modified: "text-ui-warning", added: "text-ui-success", deleted: "text-ui-danger", renamed: "text-ui-accent",
  copied: "text-ui-success", untracked: "text-ui-text-muted", conflicted: "text-ui-danger", typeChanged: "text-ui-warning",
}

function trimTrailingSlash(path: string): string {
  return path.length > 1 && path.endsWith("/") ? path.slice(0, -1) : path
}
function fileName(path: string): string {
  const normalized = trimTrailingSlash(path)
  const index = normalized.lastIndexOf("/")
  return index < 0 ? normalized : normalized.slice(index + 1)
}
function parentDir(path: string): string {
  const normalized = trimTrailingSlash(path)
  const index = normalized.lastIndexOf("/")
  return index < 0 ? "" : normalized.slice(0, index)
}
function rowKey(change: GitFileChange): string {
  return gitDiffCardKey(props.repositoryId, change.path, change.kind)
}
function changePaths(change: GitFileChange): string[] {
  return change.previousPath && change.previousPath !== change.path
    ? [change.previousPath, change.path]
    : [change.path]
}
function stageGroup(items: readonly GitFileChange[]): void {
  emit("stage", [...new Set(items.flatMap(changePaths))])
}
function canDiscard(groupKind: "conflicted" | "staged" | "unstaged" | "untracked", change: GitFileChange): boolean {
  return (groupKind === "unstaged" || groupKind === "untracked")
    && change.status !== "conflicted"
    && !change.path.endsWith("/")
}
</script>

<template>
  <UiScrollArea fade-size="sm" class="min-h-24 min-w-0 flex-1" viewport-class="px-2 pb-3 pt-1.5" data-sc-working-tree>
    <p v-if="!groups.length" class="m-0 px-2 py-2 text-xs text-ui-text-faint" data-sc-clean>{{ t("panel.clean") }}</p>
    <section v-for="group in groups" :key="group.kind" class="mb-2.5 last:mb-0" :data-sc-group="group.kind">
      <div class="mb-0.5 flex items-center justify-between gap-1 px-1.5 py-0.5">
        <h4
          class="m-0 flex min-w-0 items-center gap-1.5 text-[11px] font-medium uppercase tracking-wide"
          :class="group.kind === 'conflicted' ? 'text-ui-danger' : 'text-ui-text-muted'"
        >
          <span class="truncate">{{ group.title }}</span>
          <span
            class="rounded-full px-1.5 py-px font-mono text-[10px]"
            :class="group.kind === 'conflicted' ? 'bg-ui-danger/15 text-ui-danger' : 'bg-ui-hover text-ui-text-muted'"
            data-sc-group-count
          >{{ group.items.length }}</span>
        </h4>
        <UiButton
          v-if="group.kind === 'staged'"
          variant="ghost"
          size="icon"
          class="!h-6 !w-6"
          :label="t('sourceControl.unstageAll')"
          :disabled="disabled || busy"
          data-sc-unstage-all
          @click="emit('unstageAll')"
        >
          <Minus :size="13" :stroke-width="2" aria-hidden="true" />
        </UiButton>
        <UiButton
          v-else-if="group.kind !== 'conflicted'"
          variant="ghost"
          size="icon"
          class="!h-6 !w-6"
          :label="t('sourceControl.stageGroup')"
          :disabled="disabled || busy"
          :data-sc-stage-group="group.kind"
          @click="stageGroup(group.items)"
        >
          <Plus :size="13" :stroke-width="2" aria-hidden="true" />
        </UiButton>
      </div>

      <ul role="list" class="m-0 list-none p-0">
        <li
          v-for="change in group.items"
          :key="`${group.kind}:${change.kind}:${change.path}`"
          class="group flex min-h-7 items-center gap-0.5 rounded-md pr-1 ui-motion"
          :class="selectedKey === rowKey(change) ? 'ui-nav-active' : 'hover:bg-ui-hover'"
          :data-sc-file="change.path"
          :data-sc-kind="change.kind"
          :data-sc-status="change.status"
        >
          <button
            type="button"
            class="flex min-h-7 min-w-0 flex-1 cursor-pointer items-center gap-1.5 rounded-md py-0.5 pl-2 pr-1 text-left text-[12.5px] focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-ui-accent"
            :title="change.previousPath ? `${change.previousPath} → ${change.path}` : change.path"
            :aria-current="selectedKey === rowKey(change) ? 'true' : undefined"
            :disabled="disabled"
            @click="emit('select', change)"
          >
            <span class="min-w-0 flex-1 truncate">
              <span :class="change.status === 'deleted' && 'line-through op-70'">{{ fileName(change.path) }}</span>
              <span v-if="parentDir(change.path)" class="ml-1.5 text-[11px] text-ui-text-faint">{{ parentDir(change.path) }}</span>
            </span>
            <span class="shrink-0 font-mono text-[10.5px]">
              <span v-if="change.additions" class="text-ui-success">+{{ change.additions }}</span>
              <span v-if="change.deletions" class="ml-1 text-ui-danger">−{{ change.deletions }}</span>
            </span>
            <span class="w-3 shrink-0 text-center font-mono text-[11px] font-semibold" :class="statusColor[change.status]" :title="t(`panel.changeStatus.${change.status}`)">
              {{ statusLetter[change.status] }}
            </span>
          </button>
          <UiButton
            v-if="canDiscard(group.kind, change)"
            variant="ghost"
            size="icon"
            class="!h-6 !w-6 shrink-0 opacity-75 transition-opacity group-hover:opacity-100 focus-visible:opacity-100"
            :label="t(group.kind === 'untracked' ? 'sourceControl.discardUntrackedFile' : 'sourceControl.discardFile', { path: change.path })"
            :disabled="disabled || busy"
            data-sc-discard-file
            @click.stop="emit('discard', change)"
          >
            <Undo2 :size="12.5" :stroke-width="2" aria-hidden="true" />
          </UiButton>
          <UiButton
            v-if="group.kind === 'staged'"
            variant="ghost"
            size="icon"
            class="!h-6 !w-6 shrink-0 opacity-75 transition-opacity group-hover:opacity-100 focus-visible:opacity-100"
            :label="t('sourceControl.unstageFile', { path: change.path })"
            :disabled="disabled || busy"
            data-sc-unstage-file
            @click.stop="emit('unstage', changePaths(change))"
          >
            <Minus :size="13" :stroke-width="2" aria-hidden="true" />
          </UiButton>
          <UiButton
            v-else
            variant="ghost"
            size="icon"
            class="!h-6 !w-6 shrink-0 opacity-75 transition-opacity group-hover:opacity-100 focus-visible:opacity-100"
            :label="t(group.kind === 'conflicted' ? 'sourceControl.stageResolvedFile' : 'sourceControl.stageFile', { path: change.path })"
            :disabled="disabled || busy"
            data-sc-stage-file
            @click.stop="emit('stage', changePaths(change))"
          >
            <Plus :size="13" :stroke-width="2" aria-hidden="true" />
          </UiButton>
        </li>
      </ul>
    </section>
  </UiScrollArea>
</template>
