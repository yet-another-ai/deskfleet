<script setup lang="ts">
import { ListTree, LoaderCircle, RefreshCw } from "@lucide/vue"
import { useElementSize, useIntersectionObserver } from "@vueuse/core"
import { getActivePinia } from "pinia"
import { SplitterGroup, SplitterPanel, SplitterResizeHandle } from "reka-ui"
import { computed, nextTick, reactive, ref, shallowRef, useTemplateRef, watch } from "vue"
import { useI18n } from "vue-i18n"
import type { GitChangeKind, GitChangesMode, GitFileChange } from "@deskfleet/protocol/git"
import { pendingCommentLocate } from "../../composables/useInlineComments.ts"
import { useFileTarget } from "../../composables/useFileTarget.ts"
import { useSessionGit } from "../../composables/useSessionGit.ts"
import { commentThreadsToBlocks, isPendingCommentThread } from "../../services/inline-comments.ts"
import { useAgentSessionsStore } from "../../stores/agent-sessions.ts"
import { useInlineCommentsStore } from "../../stores/inline-comments.ts"
import { usePreviewActions } from "../../stores/previews.ts"
import UiButton from "../common/UiButton.vue"
import UiScrollArea from "../common/UiScrollArea.vue"
import GitChangeTreeSidebar from "./GitChangeTreeSidebar.vue"
import GitChangesToolbar from "./GitChangesToolbar.vue"
import GitCheckout from "./GitCheckout.vue"
import GitDiffCard from "./GitDiffCard.vue"
import { gitDiffCardKey } from "./git-diff-card.ts"
import { diffCollapseReason, gitChangeFingerprint, gitFileResourceRequest } from "./git-diff-review.ts"

const props = defineProps<{ sessionId: string; enabled: boolean; machineId?: string }>()
const { t } = useI18n()
const root = useTemplateRef<HTMLElement>("root")
const { width: panelWidth } = useElementSize(root)
const modes: GitChangesMode[] = ["base", "uncommitted"]
const mode = ref<GitChangesMode>("base")
const ignoreWhitespace = ref(false)
const { snapshot, changes, loading, error, connected, cards, expand, collapse, refresh } = useSessionGit(
  () => props.sessionId,
  () => props.enabled,
  mode,
  { ignoreWhitespace, includeContext: true },
)
const groups: GitChangeKind[] = ["branch", "staged", "unstaged", "untracked"]
const treeOpen = ref(false)
const treeChosen = ref(false)
const expanded = reactive<Record<string, true>>({})
const viewed = reactive<Record<string, true>>({})
const autoExpandAttempted = new Set<string>()
const changeFingerprints = new Map<string, string>()
const viewMode = ref<"unified" | "split">("unified")
const wrap = ref(false)
const hideViewed = ref(false)
watch(panelWidth, (width) => {
  if (!treeChosen.value && width > 0) treeOpen.value = width >= 720
})
function toggleTree(): void {
  treeChosen.value = true
  treeOpen.value = !treeOpen.value
}
watch(mode, () => {
  for (const key of Object.keys(expanded)) delete expanded[key]
  for (const key of Object.keys(viewed)) delete viewed[key]
  autoExpandAttempted.clear()
  changeFingerprints.clear()
  activeCardKey.value = null
  visibleCards.clear()
})
const repositories = computed(() => snapshot.value?.repositories.map(repository => ({
  ...repository,
  groups: groups.map(kind => ({ kind, changes: repository.changes.filter(change => change.kind === kind) })).filter(group => group.changes.length),
})) ?? [])
const plainDirectories = computed(() => snapshot.value?.directories.filter(directory => !directory.repositoryId) ?? [])
const visibleRepositories = computed(() => {
  if (!hideViewed.value) return repositories.value
  return repositories.value.map(repository => {
    const changes = repository.changes.filter(change => !viewed[cardKey(repository.id, change)])
    return {
      ...repository,
      changes,
      groups: repository.groups
        .map(group => ({ ...group, changes: group.changes.filter(change => !viewed[cardKey(repository.id, change)]) }))
        .filter(group => group.changes.length > 0),
    }
  })
})
const allViewedRepositories = computed<Record<string, true>>(() => {
  if (!hideViewed.value) return {}
  const result: Record<string, true> = {}
  for (const repository of repositories.value) {
    if (repository.changes.length > 0 && repository.changes.every(change => viewed[cardKey(repository.id, change)])) {
      result[repository.id] = true
    }
  }
  return result
})
const activePinia = getActivePinia()
const agents = activePinia ? useAgentSessionsStore(activePinia) : undefined
const inlineComments = activePinia ? useInlineCommentsStore(activePinia) : undefined
const reviewThreads = computed(() => (inlineComments
  ? inlineComments.threadsForSession(props.sessionId).filter(thread => thread.anchor.origin?.kind === "git-diff")
  : []))
const pendingReviewThreads = computed(() => reviewThreads.value.filter(isPendingCommentThread))
const reviewSubmitting = ref(false)
const reviewError = ref<string | null>(null)
const commentCounts = computed<Record<string, number>>(() => {
  const counts: Record<string, number> = {}
  for (const thread of reviewThreads.value) {
    const origin = thread.anchor.origin
    if (thread.status === "resolved" || origin?.kind !== "git-diff") continue
    const key = gitDiffCardKey(origin.repositoryId, origin.path, origin.changeKind)
    counts[key] = (counts[key] ?? 0) + 1
  }
  return counts
})
async function submitReview(): Promise<void> {
  if (!agents || !inlineComments || reviewSubmitting.value || !pendingReviewThreads.value.length) return
  const threads = pendingReviewThreads.value
  reviewSubmitting.value = true
  reviewError.value = null
  try {
    await agents.submit(props.sessionId, commentThreadsToBlocks(threads), "backlog", undefined, null)
    inlineComments.markSubmitted(props.sessionId, threads.map(thread => thread.id))
  } catch (reason) {
    reviewError.value = t("panel.reviewSubmitFailed", { error: reason instanceof Error ? reason.message : String(reason) })
  } finally {
    reviewSubmitting.value = false
  }
}

const cardsArea = useTemplateRef<InstanceType<typeof UiScrollArea>>("cardsArea")
const cardElements = new Map<string, HTMLElement>()
const observedCards = shallowRef<HTMLElement[]>([])
const cardKeyByElement = new WeakMap<Element, string>()
const visibleCards = new Map<string, IntersectionObserverEntry>()
const activeCardKey = ref<string | null>(null)

function cardKey(repositoryId: string, change: GitFileChange): string {
  return gitDiffCardKey(repositoryId, change.path, change.kind)
}
const cardLookup = computed(() => {
  const lookup = new Map<string, { repositoryId: string; change: GitFileChange }>()
  for (const repository of repositories.value) {
    for (const group of repository.groups) {
      for (const change of group.changes) lookup.set(cardKey(repository.id, change), { repositoryId: repository.id, change })
    }
  }
  return lookup
})
const visibleEntries = computed(() => {
  const entries: { key: string; repositoryId: string; change: GitFileChange }[] = []
  for (const repository of visibleRepositories.value) {
    for (const group of repository.groups) {
      for (const change of group.changes) entries.push({ key: cardKey(repository.id, change), repositoryId: repository.id, change })
    }
  }
  return entries
})
const viewedCount = computed(() => {
  let count = 0
  for (const key of cardLookup.value.keys()) if (viewed[key]) count++
  return count
})
const expandedCount = computed(() => visibleEntries.value.filter(entry => expanded[entry.key]).length)
const allExpanded = computed(() => visibleEntries.value.length > 0 && expandedCount.value === visibleEntries.value.length)

const fileTarget = useFileTarget(() => props.machineId)
const { openResourceFromAction } = usePreviewActions()

function pickActiveCard(): void {
  let top: { key: string; top: number } | undefined
  for (const [key, entry] of visibleCards) {
    if (!cardElements.has(key)) {
      visibleCards.delete(key)
      continue
    }
    if (!top || entry.boundingClientRect.top < top.top) top = { key, top: entry.boundingClientRect.top }
  }
  if (top) activeCardKey.value = top.key
}

useIntersectionObserver(observedCards, (entries) => {
  for (const entry of entries) {
    const key = cardKeyByElement.get(entry.target)
    if (!key) continue
    if (entry.isIntersecting && cardElements.get(key) === entry.target) {
      visibleCards.set(key, entry)
      autoExpandCard(key)
    } else {
      visibleCards.delete(key)
    }
  }
  pickActiveCard()
}, {
  root: () => cardsArea.value?.viewportElement ?? null,
  rootMargin: "0px",
  threshold: 0,
})

function rememberCard(key: string, instance: { element: HTMLElement | null } | null): void {
  const element = instance?.element
  const previous = cardElements.get(key)
  if (previous === element) return
  if (previous) {
    cardElements.delete(key)
    visibleCards.delete(key)
  }
  if (element) {
    cardElements.set(key, element)
    cardKeyByElement.set(element, key)
  }
  observedCards.value = [...cardElements.values()]
  pickActiveCard()
}
function autoExpandCard(key: string): void {
  if (!connected.value || viewed[key] || expanded[key] || autoExpandAttempted.has(key)) return
  const target = cardLookup.value.get(key)
  if (!target || diffCollapseReason(target.change)) return
  openCard(target.repositoryId, target.change)
}
function openCard(repositoryId: string, change: GitFileChange): void {
  const key = cardKey(repositoryId, change)
  autoExpandAttempted.add(key)
  expanded[key] = true
  expand(repositoryId, change)
}
function collapseCard(repositoryId: string, change: GitFileChange): void {
  const key = cardKey(repositoryId, change)
  autoExpandAttempted.add(key)
  delete expanded[key]
  collapse(repositoryId, change.path, change.kind)
}
function toggleCard(repositoryId: string, change: GitFileChange): void {
  if (expanded[cardKey(repositoryId, change)]) collapseCard(repositoryId, change)
  else openCard(repositoryId, change)
}
function expandAll(): void {
  for (const entry of visibleEntries.value) if (!expanded[entry.key]) openCard(entry.repositoryId, entry.change)
}
function collapseAll(): void {
  for (const entry of visibleEntries.value) if (expanded[entry.key]) collapseCard(entry.repositoryId, entry.change)
}
function setViewed(repositoryId: string, change: GitFileChange, next: boolean): void {
  const key = cardKey(repositoryId, change)
  if (next) {
    autoExpandAttempted.add(key)
    viewed[key] = true
    if (expanded[key]) collapseCard(repositoryId, change)
  } else delete viewed[key]
}
function toggleViewed(repositoryId: string, change: GitFileChange): void {
  setViewed(repositoryId, change, !viewed[cardKey(repositoryId, change)])
}
function reveal(repositoryId: string, change: GitFileChange): void {
  const key = cardKey(repositoryId, change)
  const unhide = hideViewed.value && Boolean(viewed[key])
  if (unhide) hideViewed.value = false
  openCard(repositoryId, change)
  activeCardKey.value = key
  if (unhide) {
    void nextTick(() => { cardElements.get(key)?.scrollIntoView({ block: "start" }) })
    return
  }
  cardElements.get(key)?.scrollIntoView({ block: "start" })
}
function canViewFile(change: GitFileChange): boolean {
  return change.status !== "deleted" && Boolean(fileTarget.value)
}
function viewFile(repositoryId: string, change: GitFileChange): void {
  const repository = repositories.value.find(item => item.id === repositoryId)
  const target = fileTarget.value
  if (!repository || !target || change.status === "deleted") return
  openResourceFromAction({
    request: gitFileResourceRequest({ repositoryRoot: repository.root, change, sessionId: props.sessionId, target }),
    title: change.path.split("/").at(-1),
    source: { sessionId: props.sessionId },
  })
}
watch([pendingCommentLocate, repositories], ([req, repos]) => {
  const origin = req?.sessionId === props.sessionId && req.comment.origin?.kind === "git-diff" ? req.comment.origin : undefined
  if (!origin) return
  const repo = repos.find(r => r.id === origin.repositoryId) ?? repos[0]
  const change = repo?.changes.find(c => c.path === origin.path && c.kind === origin.changeKind)
  if (repo && change) reveal(repo.id, change)
}, { immediate: true })
watch(repositories, (next) => {
  const nextFingerprints = new Map<string, string>()
  for (const repository of next) {
    for (const change of repository.changes) nextFingerprints.set(cardKey(repository.id, change), gitChangeFingerprint(change))
  }
  for (const [key, fingerprint] of nextFingerprints) {
    const previous = changeFingerprints.get(key)
    if (previous !== undefined && previous !== fingerprint) delete viewed[key]
  }
  for (const key of changeFingerprints.keys()) {
    if (nextFingerprints.has(key)) continue
    delete viewed[key]
    delete expanded[key]
    autoExpandAttempted.delete(key)
  }
  changeFingerprints.clear()
  for (const [key, fingerprint] of nextFingerprints) changeFingerprints.set(key, fingerprint)
}, { immediate: true })
</script>

<template>
  <div ref="root" class="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
    <p v-if="!enabled" class="m-0 px-4 pt-3 text-[13px] text-ui-text-muted" role="status">{{ t('panel.gitUnavailable') }}</p>
    <template v-else>
      <div class="flex shrink-0 items-center justify-between gap-2 px-3 pb-1 pt-2">
        <div role="group" :aria-label="t('panel.changeScope')" class="inline-flex min-w-0 items-center gap-0.5 rounded-md bg-ui-hover/60 p-0.5" data-git-mode-toggle>
          <button v-for="option in modes" :key="option" type="button" :aria-pressed="mode === option" :data-git-mode="option" :class="mode === option ? 'bg-ui-surface text-ui-text shadow-xs' : 'text-ui-text-muted hover:text-ui-text'" class="min-h-6 cursor-pointer truncate rounded px-2 py-0.5 text-xs font-medium ui-motion focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ui-accent" @click="mode = option">{{ t(`panel.changeMode.${option}`) }}</button>
        </div>
        <div class="flex shrink-0">
          <UiButton variant="ghost" size="icon" :class="treeOpen && 'ui-nav-active'" :label="t(treeOpen ? 'panel.hideFileTree' : 'panel.showFileTree')" :aria-pressed="treeOpen" aria-controls="git-file-tree" data-git-tree-toggle @click="toggleTree"><ListTree :size="16" :stroke-width="1.75" aria-hidden="true" /></UiButton>
          <UiButton variant="ghost" size="icon" :label="t('panel.refreshGit')" :disabled="loading" @click="refresh"><RefreshCw :size="16" :stroke-width="1.75" aria-hidden="true" /></UiButton>
        </div>
      </div>
      <p v-if="loading && !snapshot" class="m-0 flex shrink-0 items-center gap-2 px-3 text-[13px] text-ui-text-muted" role="status"><LoaderCircle :size="14" class="animate-spin" aria-hidden="true" />{{ t('panel.gitLoading') }}</p>
      <div v-if="error || !connected" class="flex shrink-0 flex-col gap-1 px-3 text-[13px]">
        <p v-if="error" class="m-0 break-words text-ui-danger" role="alert">{{ error }}</p>
        <p v-if="!connected" class="m-0 text-ui-warning" role="status">{{ t('panel.gitPaused') }}</p>
        <p v-if="snapshot" class="m-0 text-ui-text-muted">{{ t('panel.gitStale') }}</p>
      </div>
      <GitChangesToolbar
        v-if="snapshot"
        :summary="changes"
        :viewed-count="viewedCount"
        :expanded-count="expandedCount"
        :all-expanded="allExpanded"
        :view-mode="viewMode"
        :wrap="wrap"
        :hide-viewed="hideViewed"
        :ignore-whitespace="ignoreWhitespace"
        :pending-review-count="pendingReviewThreads.length"
        :review-submitting="reviewSubmitting"
        :disabled="!connected"
        @expand-all="expandAll"
        @collapse-all="collapseAll"
        @submit-review="submitReview"
        @update:view-mode="viewMode = $event"
        @update:wrap="wrap = $event"
        @update:hide-viewed="hideViewed = $event"
        @update:ignore-whitespace="ignoreWhitespace = $event"
      />
      <p v-if="reviewError" class="m-0 shrink-0 border-b border-ui-border px-3 py-2 text-[13px] text-ui-danger" role="alert" data-git-review-error>{{ reviewError }}</p>
      <div
        id="git-file-tree"
        class="flex min-h-0 min-w-0 flex-1 overflow-hidden"
        :data-git-split="treeOpen ? '' : undefined"
      >
        <SplitterGroup direction="horizontal" class="flex min-h-0 min-w-0 flex-1 overflow-hidden">
          <template v-if="treeOpen">
            <SplitterPanel id="git-tree-panel" :order="1" :default-size="28" :min-size="16" :max-size="46" class="min-w-0">
              <GitChangeTreeSidebar
                class="h-full"
                :repositories="visibleRepositories"
                :plain-directories="plainDirectories"
                :active-key="activeCardKey"
                :viewed-keys="viewed"
                :all-viewed-repositories="allViewedRepositories"
                :comment-counts="commentCounts"
                :disabled="!connected"
                @select="reveal"
                @toggle-viewed="toggleViewed"
              />
            </SplitterPanel>
            <SplitterResizeHandle
              id="git-tree-resize-handle"
              class="group relative w-1 shrink-0 cursor-col-resize bg-transparent outline-none focus-visible:bg-ui-accent/30 data-[state=drag]:bg-ui-accent/30"
              :aria-label="t('panel.resizeFileTree')"
            >
              <span class="pointer-events-none absolute inset-y-0 left-1/2 w-px -translate-x-1/2 bg-ui-border ui-motion group-hover:bg-ui-accent/60 group-data-[state=drag]:bg-ui-accent" aria-hidden="true" />
            </SplitterResizeHandle>
          </template>
          <SplitterPanel id="git-cards-panel" :order="2" class="min-w-0">
            <UiScrollArea ref="cardsArea" data-git-cards class="h-full min-h-0 min-w-0 flex-1" viewport-class="px-3 pb-4">
              <section v-for="repository in visibleRepositories" :key="repository.id" :data-repository="repository.id" class="min-w-0">
                <GitCheckout :root="repository.root" :branch="repository.branch" :head="repository.head" :base-branch="repository.baseBranch" />
                <p v-if="repository.error" class="m-0 break-words text-[13px] text-ui-danger" role="alert">{{ repository.error }}</p>
                <p v-else-if="!repository.changes.length" class="m-0 text-[13px] text-ui-text-faint">{{ t(allViewedRepositories[repository.id] ? 'panel.allViewedHidden' : 'panel.clean') }}</p>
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
                    :viewed="!!viewed[cardKey(repository.id, change)]"
                    :view-mode="viewMode"
                    :wrap="wrap"
                    :can-view-file="canViewFile(change)"
                    :prompt="diffCollapseReason(change)"
                    @toggle="toggleCard(repository.id, change)"
                    @update:viewed="setViewed(repository.id, change, $event)"
                    @view="viewFile(repository.id, change)"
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
          </SplitterPanel>
        </SplitterGroup>
      </div>
    </template>
  </div>
</template>
