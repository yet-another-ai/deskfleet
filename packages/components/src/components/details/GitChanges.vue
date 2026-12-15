<script setup lang="ts">
import { ChevronRight, Copy, ListTree, LoaderCircle, RefreshCw } from "@lucide/vue"
import { computed, reactive, ref, watch } from "vue"
import { useI18n } from "vue-i18n"
import type { GitChangeKind, GitChangesMode, GitFileChange } from "@deskfleet/protocol/git"
import { pendingCommentLocate } from "../../composables/useInlineComments.ts"
import { useSessionGit } from "../../composables/useSessionGit.ts"
import { gitDiffCardKey } from "./git-diff-card.ts"
import UiButton from "../common/UiButton.vue"
import UiContextMenu from "../common/UiContextMenu.vue"
import { copyClipboardText, UiMenuItem } from "../common/ui-menu.ts"
import UiScrollArea from "../common/UiScrollArea.vue"
import GitChangeFile from "./GitChangeFile.vue"
import GitCheckout from "./GitCheckout.vue"
import GitDiffCard from "./GitDiffCard.vue"
import { buildChangeTree, flattenChangeTree, type ChangeTree, type ChangeTreeRow } from "./git-change-tree.ts"

const props = defineProps<{ sessionId: string; enabled: boolean }>()
const { t } = useI18n()
const modes: GitChangesMode[] = ["base", "uncommitted"]
const mode = ref<GitChangesMode>("base")
const { snapshot, loading, error, connected, cards, expand, collapse, refresh } = useSessionGit(() => props.sessionId, () => props.enabled, mode)
const groups: GitChangeKind[] = ["branch", "staged", "unstaged", "untracked"]
const treeOpen = ref(false)
const collapsedDirectories = reactive<Record<string, true>>({})
const expanded = reactive<Record<string, true>>({})
watch(mode, () => {
  for (const key of Object.keys(expanded)) delete expanded[key]
})
const cardElements = new Map<string, HTMLElement>()
const repositories = computed(() => snapshot.value?.repositories.map(repository => ({
  ...repository,
  groups: groups.map(kind => ({ kind, changes: repository.changes.filter(change => change.kind === kind) })).filter(group => group.changes.length),
})) ?? [])
const plainDirectories = computed(() => snapshot.value?.directories.filter(directory => !directory.repositoryId) ?? [])
const trees = computed(() => {
  const result = new Map<string, ChangeTree>()
  for (const repository of repositories.value) {
    for (const group of repository.groups) result.set(`${repository.id}\0${group.kind}`, buildChangeTree(group.changes))
  }
  return result
})
const emptyTree: ChangeTree = { directories: [], files: [] }

function directoryKey(repositoryId: string, kind: GitChangeKind, path: string): string {
  return `${repositoryId}\0${kind}\0${path}`
}
function treeFor(repositoryId: string, kind: GitChangeKind): ChangeTree {
  return trees.value.get(`${repositoryId}\0${kind}`) ?? emptyTree
}
function treeRows(repositoryId: string, kind: GitChangeKind): ChangeTreeRow[] {
  return flattenChangeTree(treeFor(repositoryId, kind), collapsedDirectories, path => directoryKey(repositoryId, kind, path))
}
function toggleDirectory(key: string): void {
  if (collapsedDirectories[key]) delete collapsedDirectories[key]
  else collapsedDirectories[key] = true
}
function cardKey(repositoryId: string, change: GitFileChange): string {
  return gitDiffCardKey(repositoryId, change.path, change.kind)
}
function rememberCard(key: string, instance: { element: HTMLElement | null } | null): void {
  const element = instance?.element
  if (element) cardElements.set(key, element)
  else cardElements.delete(key)
}
function openCard(repositoryId: string, change: GitFileChange): void {
  expanded[cardKey(repositoryId, change)] = true
  expand(repositoryId, change)
}
function toggleCard(repositoryId: string, change: GitFileChange): void {
  const key = cardKey(repositoryId, change)
  if (expanded[key]) {
    delete expanded[key]
    collapse(repositoryId, change.path, change.kind)
    return
  }
  openCard(repositoryId, change)
}
function reveal(repositoryId: string, change: GitFileChange): void {
  openCard(repositoryId, change)
  cardElements.get(cardKey(repositoryId, change))?.scrollIntoView({ block: "start" })
}
watch([pendingCommentLocate, repositories], ([req, repos]) => {
  const origin = req?.sessionId === props.sessionId && req.comment.origin?.kind === "git-diff" ? req.comment.origin : undefined
  if (!origin) return
  const repo = repos.find(r => r.id === origin.repositoryId) ?? repos[0]
  const change = repo?.changes.find(c => c.path === origin.path && c.kind === origin.changeKind)
  if (repo && change) reveal(repo.id, change)
}, { immediate: true })
</script>

<template>
  <div class="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
    <p v-if="!enabled" class="m-0 px-4 pt-3 text-[13px] text-ui-text-muted" role="status">{{ t('panel.gitUnavailable') }}</p>
    <template v-else>
      <div class="flex shrink-0 items-center justify-between gap-2 px-3 pb-1 pt-2">
        <div role="group" :aria-label="t('panel.changeScope')" class="inline-flex min-w-0 items-center gap-0.5 rounded-md bg-ui-hover/60 p-0.5" data-git-mode-toggle>
          <button v-for="option in modes" :key="option" type="button" :aria-pressed="mode === option" :data-git-mode="option" :class="mode === option ? 'bg-ui-surface text-ui-text shadow-xs' : 'text-ui-text-muted hover:text-ui-text'" class="min-h-6 cursor-pointer truncate rounded px-2 py-0.5 text-xs font-medium ui-motion focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ui-accent" @click="mode = option">{{ t(`panel.changeMode.${option}`) }}</button>
        </div>
        <div class="flex shrink-0">
          <UiButton variant="ghost" size="icon" :class="treeOpen && 'ui-nav-active'" :label="t(treeOpen ? 'panel.hideFileTree' : 'panel.showFileTree')" :aria-pressed="treeOpen" aria-controls="git-file-tree" data-git-tree-toggle @click="treeOpen = !treeOpen"><ListTree :size="16" :stroke-width="1.75" aria-hidden="true" /></UiButton>
          <UiButton variant="ghost" size="icon" :label="t('panel.refreshGit')" :disabled="loading" @click="refresh"><RefreshCw :size="16" :stroke-width="1.75" aria-hidden="true" /></UiButton>
        </div>
      </div>
      <p v-if="loading && !snapshot" class="m-0 flex shrink-0 items-center gap-2 px-3 text-[13px] text-ui-text-muted" role="status"><LoaderCircle :size="14" class="animate-spin" aria-hidden="true" />{{ t('panel.gitLoading') }}</p>
      <div v-if="error || !connected" class="flex shrink-0 flex-col gap-1 px-3 text-[13px]">
        <p v-if="error" class="m-0 break-words text-ui-danger" role="alert">{{ error }}</p>
        <p v-if="!connected" class="m-0 text-ui-warning" role="status">{{ t('panel.gitPaused') }}</p>
        <p v-if="snapshot" class="m-0 text-ui-text-muted">{{ t('panel.gitStale') }}</p>
      </div>
      <div
        id="git-file-tree"
        class="flex min-h-0 min-w-0 flex-1 overflow-hidden"
        :class="treeOpen && 'flex-row'"
        :data-git-split="treeOpen ? '' : undefined"
      >
        <UiScrollArea
          v-if="treeOpen"
          fade-size="sm"
          class="min-h-0 w-[42%] max-w-52 min-w-0 shrink-0 border-r border-ui-border"
          viewport-class="px-3 pb-4"
          role="navigation"
          :aria-label="t('panel.fileTree')"
          data-git-tree
        >
          <section v-for="repository in repositories" :key="repository.id" class="min-w-0">
            <GitCheckout :root="repository.root" :branch="repository.branch" :head="repository.head" :base-branch="repository.baseBranch" />
            <p v-if="repository.error" class="m-0 break-words text-[13px] text-ui-danger" role="alert">{{ repository.error }}</p>
            <p v-else-if="!repository.changes.length" class="m-0 text-[13px] text-ui-text-faint">{{ t('panel.clean') }}</p>
            <div v-for="group in repository.groups" :key="group.kind" class="mt-3" :data-kind="group.kind">
              <h4 class="m-0 mb-1 flex items-center justify-between text-xs font-medium text-ui-text-muted"><span>{{ t(`panel.changeKind.${group.kind}`) }}</span><span>{{ group.changes.length }}</span></h4>
              <ul>
                <li v-for="row in treeRows(repository.id, group.kind)" :key="`${row.type}:${row.path}`">
                  <UiContextMenu v-if="row.type === 'directory'" :label="row.path" menu-class="w-44">
                    <button
                      type="button"
                      class="flex min-h-7 w-full cursor-pointer items-center gap-1 rounded-md py-0.5 pr-1.5 text-left text-[13px] text-ui-text-muted ui-motion hover:bg-ui-hover"
                      :style="{ paddingLeft: `${6 + row.depth * 12}px` }"
                      :aria-expanded="!row.collapsed"
                      :aria-label="t(row.collapsed ? 'panel.expandDirectory' : 'panel.collapseDirectory', { path: row.path })"
                      :data-git-directory="row.path"
                      :title="row.path"
                      @click="toggleDirectory(directoryKey(repository.id, group.kind, row.path))"
                    >
                      <ChevronRight :size="14" :stroke-width="1.75" class="shrink-0 ui-motion" :class="!row.collapsed && 'rotate-90'" aria-hidden="true" />
                      <span class="truncate">{{ row.name }}</span>
                    </button>
                    <template #menu>
                      <UiMenuItem :icon="Copy" data-git-directory-action="copy-path" @select="copyClipboardText(row.path)">{{ t("contextMenu.copyPath") }}</UiMenuItem>
                    </template>
                  </UiContextMenu>
                  <GitChangeFile
                    v-else-if="row.change"
                    :change="row.change"
                    :repository-id="repository.id"
                    :depth="row.depth"
                    :selected="!!expanded[cardKey(repository.id, row.change)]"
                    :disabled="!connected"
                    @select="reveal(repository.id, row.change)"
                  />
                </li>
              </ul>
            </div>
          </section>
          <section v-for="directory in plainDirectories" :key="directory.path">
            <h3 class="m-0 mb-1 break-all text-[13px] font-medium">{{ directory.path }}</h3>
            <p v-if="directory.error" class="m-0 break-words text-[13px] text-ui-danger" role="alert">{{ directory.error }}</p>
            <p v-else class="m-0 text-[13px] text-ui-text-faint">{{ t('panel.notGit') }}</p>
          </section>
        </UiScrollArea>
        <UiScrollArea data-git-cards class="min-h-0 min-w-0 flex-1" viewport-class="px-3 pb-4">
          <section v-for="repository in repositories" :key="repository.id" :data-repository="repository.id" class="min-w-0">
            <GitCheckout :root="repository.root" :branch="repository.branch" :head="repository.head" :base-branch="repository.baseBranch" />
            <p v-if="repository.error" class="m-0 break-words text-[13px] text-ui-danger" role="alert">{{ repository.error }}</p>
            <p v-else-if="!repository.changes.length" class="m-0 text-[13px] text-ui-text-faint">{{ t('panel.clean') }}</p>
            <div v-for="group in repository.groups" :key="group.kind" class="mt-3" :data-kind="group.kind">
              <h4 class="m-0 mb-1 flex items-center justify-between text-xs font-medium text-ui-text-muted"><span>{{ t(`panel.changeKind.${group.kind}`) }}</span><span>{{ group.changes.length }}</span></h4>
              <GitDiffCard
                v-for="change in group.changes"
                :key="cardKey(repository.id, change)"
                :ref="(instance) => rememberCard(cardKey(repository.id, change), instance as { element: HTMLElement | null } | null)"
                :change="change"
                :repository-id="repository.id"
                :expanded="!!expanded[cardKey(repository.id, change)]"
                :card="cards.get(cardKey(repository.id, change))"
                :connected="connected && enabled"
                :panel-error="error"
                @toggle="toggleCard(repository.id, change)"
              />
            </div>
          </section>
          <template v-if="!treeOpen">
            <section v-for="directory in plainDirectories" :key="directory.path">
              <h3 class="m-0 mb-1 break-all text-[13px] font-medium">{{ directory.path }}</h3>
              <p v-if="directory.error" class="m-0 break-words text-[13px] text-ui-danger" role="alert">{{ directory.error }}</p>
              <p v-else class="m-0 text-[13px] text-ui-text-faint">{{ t('panel.notGit') }}</p>
            </section>
          </template>
        </UiScrollArea>
      </div>
    </template>
  </div>
</template>
