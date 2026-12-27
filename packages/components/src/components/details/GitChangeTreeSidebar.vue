<script setup lang="ts">
import { ChevronRight, Copy, Folder, FolderOpen, Search } from "@lucide/vue"
import { computed, reactive, ref, useTemplateRef, watch } from "vue"
import { useI18n } from "vue-i18n"
import type { GitChangeKind, GitFileChange } from "@deskfleet/protocol/git"
import UiButton from "../common/UiButton.vue"
import UiContextMenu from "../common/UiContextMenu.vue"
import { copyClipboardText, UiMenuItem } from "../common/ui-menu.ts"
import UiScrollArea from "../common/UiScrollArea.vue"
import UiSearchBar from "../common/UiSearchBar.vue"
import GitChangeFile from "./GitChangeFile.vue"
import { gitDiffCardKey } from "./git-diff-card.ts"
import { useGitViewport } from "./useGitViewport.ts"
import {
  buildChangeTree,
  filterChangeTree,
  flattenChangeTree,
  type ChangeTree,
  type ChangeTreeFilterOptions,
  type ChangeTreeRow,
} from "./git-change-tree.ts"

interface SidebarChangeGroup {
  kind: GitChangeKind
  changes: GitFileChange[]
}

interface SidebarRepository {
  id: string
  root: string
  branch: string | null
  head: string | null
  baseBranch?: string | null
  error?: string
  groups: SidebarChangeGroup[]
}

const props = defineProps<{
  repositories: readonly SidebarRepository[]
  plainDirectories: readonly { path: string; repositoryId: string | null; error?: string }[]
  /** Card key of the file currently in view. */
  activeKey?: string | null
  viewedKeys?: Readonly<Record<string, true>>
  allViewedRepositories?: Readonly<Record<string, true>>
  commentCounts?: Readonly<Record<string, number>>
  disabled: boolean
}>()
const emit = defineEmits<{
  select: [repositoryId: string, change: GitFileChange]
  toggleViewed: [repositoryId: string, change: GitFileChange]
}>()

const { t } = useI18n()
const emptyTree: ChangeTree = { directories: [], files: [] }
const query = ref("")
const searchOpen = ref(true)
const caseSensitive = ref(false)
const wholeWord = ref(false)
const regex = ref(false)
const searchIndex = ref(0)
const collapsedDirectories = reactive<Record<string, true>>({})

const invalidRegex = computed(() => {
  if (!regex.value || !query.value.trim()) return false
  try {
    new RegExp(query.value)
    return false
  } catch {
    return true
  }
})
const filterOptions = computed<ChangeTreeFilterOptions>(() => ({
  caseSensitive: caseSensitive.value,
  wholeWord: wholeWord.value,
  regex: regex.value,
}))
const filtering = computed(() => query.value.trim().length > 0 && !invalidRegex.value)

const trees = computed(() => {
  const result = new Map<string, ChangeTree>()
  for (const repository of props.repositories) {
    for (const group of repository.groups) {
      const built = buildChangeTree(group.changes)
      result.set(treeKey(repository.id, group.kind), filtering.value ? filterChangeTree(built, query.value, filterOptions.value) : built)
    }
  }
  return result
})

function treeKey(repositoryId: string, kind: GitChangeKind): string {
  return `${repositoryId}\0${kind}`
}
function directoryKey(repositoryId: string, kind: GitChangeKind, path: string): string {
  return `${repositoryId}\0${kind}\0${path}`
}
function treeFor(repositoryId: string, kind: GitChangeKind): ChangeTree {
  return trees.value.get(treeKey(repositoryId, kind)) ?? emptyTree
}
function treeRows(repositoryId: string, kind: GitChangeKind): ChangeTreeRow[] {
  const tree = treeFor(repositoryId, kind)
  // While filtering, show every matching row regardless of the previous collapsed state.
  if (filtering.value) return flattenChangeTree(tree, {}, path => path)
  return flattenChangeTree(tree, collapsedDirectories, path => directoryKey(repositoryId, kind, path))
}
function toggleDirectory(key: string): void {
  if (collapsedDirectories[key]) delete collapsedDirectories[key]
  else collapsedDirectories[key] = true
}
function cardKey(repositoryId: string, change: GitFileChange): string {
  return gitDiffCardKey(repositoryId, change.path, change.kind)
}

const sections = computed(() => {
  return props.repositories.map((repository) => ({
    repository,
    groups: repository.groups.flatMap((group) => {
      const rows = treeRows(repository.id, group.kind)
      const count = filtering.value ? rows.filter(row => row.type === "file").length : group.changes.length
      if (filtering.value && count === 0) return []
      return [{ kind: group.kind, count, rows }]
    }),
  })).filter(section => !filtering.value || section.groups.length > 0 || Boolean(section.repository.error))
})

const treeArea = useTemplateRef<InstanceType<typeof UiScrollArea>>("treeArea")
const { visible: treeWindow, measure } = useGitViewport(
  () => sections.value,
  () => treeArea.value?.viewportElement ?? null,
  (id, kind, row) => `${id}\0${kind}\0${row.type}\0${row.path}`,
  32,
)

const matches = computed(() => {
  if (!filtering.value) return []
  const found: { repositoryId: string; change: GitFileChange }[] = []
  for (const { repository, groups } of sections.value) {
    for (const group of groups) {
      for (const row of group.rows) {
        if (row.type === "file" && row.change) found.push({ repositoryId: repository.id, change: row.change })
      }
    }
  }
  return found
})
const activeSearchIndex = computed(() => {
  if (!query.value.trim() || !filtering.value || !matches.value.length) return -1
  return Math.min(searchIndex.value, matches.value.length - 1)
})
watch([query, caseSensitive, wholeWord, regex], () => { searchIndex.value = 0 })

function closeSearch(): void {
  searchOpen.value = false
  query.value = ""
}
function navigateMatch(step: 1 | -1): void {
  const found = matches.value
  if (!found.length) return
  searchIndex.value = (searchIndex.value + step + found.length) % found.length
  const match = found[searchIndex.value]!
  emit("select", match.repositoryId, match.change)
}
function selectFile(repositoryId: string, change: GitFileChange): void {
  const index = matches.value.findIndex(match => match.repositoryId === repositoryId && match.change.path === change.path && match.change.kind === change.kind)
  if (index >= 0) searchIndex.value = index
  emit("select", repositoryId, change)
}
</script>

<template>
  <div class="flex h-full min-h-0 min-w-0 flex-col" role="navigation" :aria-label="t('panel.fileTree')" data-git-tree>
    <div class="flex shrink-0 items-center gap-1 px-2 pb-1 pt-2">
      <template v-if="searchOpen">
        <UiSearchBar
          v-model:query="query"
          v-model:case-sensitive="caseSensitive"
          v-model:whole-word="wholeWord"
          v-model:regex="regex"
          class="min-w-0 flex-1"
          style="width: 100%"
          :open="searchOpen"
          :label="t('panel.searchFiles')"
          :placeholder="t('panel.searchPlaceholder')"
          :match-count="matches.length"
          :active-index="activeSearchIndex"
          :invalid-regex="invalidRegex"
          @next="navigateMatch(1)"
          @previous="navigateMatch(-1)"
          @close="closeSearch"
        />
      </template>
      <UiButton v-else variant="ghost" size="icon" :label="t('panel.searchFiles')" data-git-tree-search-toggle @click="searchOpen = true">
        <Search :size="15" :stroke-width="1.75" aria-hidden="true" />
      </UiButton>
    </div>
    <p v-if="filtering && !matches.length" class="m-0 px-3 py-2 text-[13px] text-ui-text-faint" role="status" data-git-tree-empty>{{ t('panel.noMatchingFiles') }}</p>
    <UiScrollArea ref="treeArea" fade-size="sm" class="min-h-0 min-w-0 flex-1" viewport-class="px-2 pb-4">
      <div class="relative" :style="{ height: treeWindow.height }">
        <section v-for="section in treeWindow.sections" :key="section.repository.id" class="min-w-0">
          <div v-if="section.header" :ref="measure" v-bind="section.header" class="flow-root">
            <h3 v-if="repositories.length > 1" class="m-0 mb-1 truncate text-[13px] font-medium" :title="section.repository.root">{{ section.repository.root }}</h3>
            <p v-if="section.repository.error" class="m-0 break-words text-[13px] text-ui-danger" role="alert">{{ section.repository.error }}</p>
            <p v-else-if="!section.repository.groups.length" class="m-0 text-[13px] text-ui-text-faint">{{ t(allViewedRepositories?.[section.repository.id] ? 'panel.allViewedHidden' : 'panel.clean') }}</p>
          </div>
          <div v-for="group in section.groups" :key="group.kind" :data-kind="group.kind">
            <h4 v-if="group.header" :ref="measure" v-bind="group.header" class="m-0 flex items-center justify-between pb-1 pt-3 text-xs font-medium text-ui-text-muted"><span>{{ t(`panel.changeKind.${group.kind}`) }}</span><span data-git-group-count>{{ group.count }}</span></h4>
            <ul>
              <li v-for="{ row, key, attrs } in group.rows" :key="key" :ref="measure" v-bind="attrs">
                <UiContextMenu v-if="row.type === 'directory'" :label="row.path" menu-class="w-44">
                  <button
                    type="button"
                    class="flex min-h-7 w-full cursor-pointer items-center gap-1 rounded-md py-0.5 pr-1.5 text-left text-[13px] text-ui-text-muted ui-motion hover:bg-ui-hover"
                    :style="{ paddingLeft: `${6 + row.depth * 12}px` }"
                    :aria-expanded="!row.collapsed"
                    :aria-label="t(row.collapsed ? 'panel.expandDirectory' : 'panel.collapseDirectory', { path: row.path })"
                    :data-git-directory="row.path"
                    :title="row.path"
                    @click="toggleDirectory(directoryKey(section.repository.id, group.kind, row.path))"
                  >
                    <ChevronRight :size="14" :stroke-width="1.75" class="shrink-0 ui-motion" :class="!row.collapsed && 'rotate-90'" aria-hidden="true" />
                    <FolderOpen v-if="!row.collapsed" :size="14" :stroke-width="1.75" class="shrink-0 text-ui-accent" aria-hidden="true" />
                    <Folder v-else :size="14" :stroke-width="1.75" class="shrink-0 text-ui-text-muted" aria-hidden="true" />
                    <span class="truncate">{{ row.name }}</span>
                  </button>
                  <template #menu>
                    <UiMenuItem :icon="Copy" data-git-directory-action="copy-path" @select="copyClipboardText(row.path)">{{ t("contextMenu.copyPath") }}</UiMenuItem>
                  </template>
                </UiContextMenu>
                <GitChangeFile
                  v-else-if="row.change"
                  :change="row.change"
                  :repository-id="section.repository.id"
                  :depth="row.depth"
                  :selected="activeKey === cardKey(section.repository.id, row.change)"
                  :viewed="!!viewedKeys?.[cardKey(section.repository.id, row.change)]"
                  :comment-count="commentCounts?.[cardKey(section.repository.id, row.change)]"
                  :disabled="disabled"
                  @select="selectFile(section.repository.id, row.change)"
                  @toggle-viewed="emit('toggleViewed', section.repository.id, row.change)"
                />
              </li>
            </ul>
          </div>
        </section>
      </div>
      <section v-for="directory in plainDirectories" :key="directory.path">
        <h3 class="m-0 mb-1 break-all text-[13px] font-medium">{{ directory.path }}</h3>
        <p v-if="directory.error" class="m-0 break-words text-[13px] text-ui-danger" role="alert">{{ directory.error }}</p>
        <p v-else class="m-0 text-[13px] text-ui-text-faint">{{ t('panel.notGit') }}</p>
      </section>
    </UiScrollArea>
  </div>
</template>
