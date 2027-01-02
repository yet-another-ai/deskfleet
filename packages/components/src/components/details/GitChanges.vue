<script setup lang="ts">
import { ListTree, LoaderCircle, RefreshCw } from "@lucide/vue"
import { useElementSize, useIntersectionObserver, useRafFn } from "@vueuse/core"
import { getActivePinia } from "pinia"
import { SplitterGroup, SplitterPanel, SplitterResizeHandle } from "reka-ui"
import { computed, nextTick, reactive, ref, shallowRef, triggerRef, useTemplateRef, watch } from "vue"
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
import { diffCollapseReason, gitChangeFingerprint, gitFileResourceRequest, largeDiffPayload } from "./git-diff-review.ts"
import { useGitDiffWorker } from "./useGitDiffWorker.ts"
import { useGitViewport } from "./useGitViewport.ts"

const props = defineProps<{ sessionId: string; enabled: boolean; machineId?: string }>()
const { t } = useI18n()
const root = useTemplateRef<HTMLElement>("root")
const { width: panelWidth } = useElementSize(root)
const modes: GitChangesMode[] = ["base", "uncommitted"]
const mode = ref<GitChangesMode>("base")
const ignoreWhitespace = ref(false)
const prepareDiff = useGitDiffWorker()
const { snapshot, changes, loading, error, connected, cards, expand, collapse, refresh } = useSessionGit(
  () => props.sessionId,
  () => props.enabled,
  mode,
  { ignoreWhitespace, includeContext: true },
)
const groups: GitChangeKind[] = ["branch", "staged", "unstaged", "untracked"]
const treeOpen = ref(false)
const treeChosen = ref(false)
const collapsed = reactive<Record<string, boolean>>({})
const viewed = reactive<Record<string, true>>({})
const largePayloads = reactive(new Set<string>())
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
  for (const key of Object.keys(collapsed)) delete collapsed[key]
  for (const key of Object.keys(viewed)) delete viewed[key]
  largePayloads.clear()
  changeFingerprints.clear()
  activeCardKey.value = null
  opening = undefined
  revealed = undefined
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
const observedCards = shallowRef(cardElements)
const cardKeyByElement = new WeakMap<Element, string>()
const visibleCards = new Map<string, IntersectionObserverEntry>()
const activeCardKey = ref<string | null>(null)
let opening: string | undefined
let revealed: string | undefined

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
const { visible: cardWindow, windowed, measure, scrollToKey } = useGitViewport(
  () => visibleRepositories.value.map(repository => ({
    repository,
    groups: repository.groups.map(group => ({ kind: group.kind, count: group.changes.length, rows: group.changes })),
  })),
  () => cardsArea.value?.viewportElement ?? null,
  (id, _, change) => cardKey(id, change),
  50,
  () => {
    const origin = reviewThreads.value.find(thread => thread.id === inlineComments?.activeThreadId)?.anchor.origin
    if (origin?.kind === "git-diff") return gitDiffCardKey(origin.repositoryId, origin.path, origin.changeKind)
  },
)
const viewedCount = computed(() => {
  let count = 0
  for (const key of cardLookup.value.keys()) if (viewed[key]) count++
  return count
})
const cardPrompt = (key: string, change: GitFileChange) => largePayloads.has(key) ? "large" as const : diffCollapseReason(change)
const isExpanded = (key: string, change: GitFileChange) => collapsed[key] !== undefined ? !collapsed[key] : !cardPrompt(key, change)
const expandedCount = computed(() => visibleEntries.value.filter(entry => isExpanded(entry.key, entry.change)).length)
const allExpanded = computed(() => visibleEntries.value.length > 0 && expandedCount.value === visibleEntries.value.length)

const fileTarget = useFileTarget(() => props.machineId)
const { openResourceFromAction } = usePreviewActions()

function loadVisibleCard(): void {
  const ordered = [...visibleCards].sort((a, b) => a[1].boundingClientRect.top - b[1].boundingClientRect.top)
  if (revealed && !visibleCards.has(revealed)) revealed = undefined
  if (ordered.length) activeCardKey.value = revealed ?? ordered[0]![0]
  // Opening the first diff often pushes most of the other headers out of
  // view. Wait for its actual layout before requesting another file.
  if (opening && visibleCards.has(opening)) return
  opening = undefined
  if (!connected.value) return
  // At the end of the list a jump can't align the target to the top. Loading
  // a preceding file would push the requested diff right back off screen.
  const start = revealed ? ordered.findIndex(([key]) => key === revealed) + 1 : 0
  for (const [key] of ordered.slice(start)) {
    const target = cardLookup.value.get(key)
    if (!target || !isExpanded(key, target.change) || cards.value.has(key)) continue
    opening = key
    expand(target.repositoryId, target.change)
    break
  }
}

useIntersectionObserver(() => [...observedCards.value.values()], (entries) => {
  for (const entry of entries) {
    const key = cardKeyByElement.get(entry.target)
    if (!key || cardElements.get(key) !== entry.target) continue
    if (entry.isIntersecting) visibleCards.set(key, entry)
    else visibleCards.delete(key)
  }
  loadVisibleCard()
}, {
  root: () => cardsArea.value?.viewportElement ?? null,
  rootMargin: "0px",
  threshold: 0,
})
watch(connected, value => { if (value) loadVisibleCard() })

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
  triggerRef(observedCards)
}
// Virtual rows move on the frame after ResizeObserver measures the new diff.
// Sample intersections after those positions reach the DOM.
const sampleLayout = useRafFn(() => triggerRef(observedCards), { immediate: false, once: true })
const waitForMeasurement = useRafFn(sampleLayout.resume, { immediate: false, once: true })
function cardReady(key: string): void {
  if (key !== opening) return
  opening = undefined
  if (windowed.value) waitForMeasurement.resume()
  else triggerRef(observedCards)
}
function openCard(repositoryId: string, change: GitFileChange): void {
  collapsed[cardKey(repositoryId, change)] = false
  expand(repositoryId, change)
}
function collapseCard(repositoryId: string, change: GitFileChange): void {
  const key = cardKey(repositoryId, change)
  if (key === revealed) revealed = undefined
  collapsed[key] = true
  collapse(repositoryId, change.path, change.kind)
  cardReady(key)
}
watch(cards, current => {
  const key = opening
  if (!key || key === revealed || collapsed[key] === false) return
  const diff = current.get(key)?.diff
  const target = cardLookup.value.get(key)
  if (!diff || !target || !largeDiffPayload(diff)) return
  largePayloads.add(key)
  collapse(target.repositoryId, target.change.path, target.change.kind)
  cardReady(key)
})
function toggleCard(repositoryId: string, change: GitFileChange): void {
  if (isExpanded(cardKey(repositoryId, change), change)) collapseCard(repositoryId, change)
  else openCard(repositoryId, change)
}
function expandAll(): void {
  for (const entry of visibleEntries.value) collapsed[entry.key] = false
  loadVisibleCard()
}
function collapseAll(): void {
  opening = undefined
  for (const { repositoryId, change } of cardLookup.value.values()) collapseCard(repositoryId, change)
}
function setViewed(repositoryId: string, change: GitFileChange, next: boolean): void {
  const key = cardKey(repositoryId, change)
  if (next) {
    viewed[key] = true
    collapseCard(repositoryId, change)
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
  revealed = key
  const scroll = () => {
    const element = cardElements.get(key)
    if (element) element.scrollIntoView({ block: "start" })
    else scrollToKey(key)
  }
  if (unhide || !cardElements.has(key)) void nextTick(scroll)
  else scroll()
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
  if (req?.sessionId !== props.sessionId) return
  const origin = inlineComments?.findThread(props.sessionId, req.id)?.anchor.origin
  if (origin?.kind !== "git-diff") return
  const repo = repos.find(r => r.id === origin.repositoryId)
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
    delete collapsed[key]
    largePayloads.delete(key)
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
              <div class="relative" :style="{ height: cardWindow.height }">
                <section v-for="{ repository, header, groups: cardGroups } in cardWindow.sections" :key="repository.id" :data-repository="repository.id" class="min-w-0">
                  <div v-if="header" :ref="measure" v-bind="header" class="flow-root">
                    <GitCheckout :root="repository.root" :branch="repository.branch" :head="repository.head" :base-branch="repository.baseBranch" />
                    <p v-if="repository.error" class="m-0 break-words text-[13px] text-ui-danger" role="alert">{{ repository.error }}</p>
                    <p v-else-if="!repository.changes.length" class="m-0 text-[13px] text-ui-text-faint">{{ t(allViewedRepositories[repository.id] ? 'panel.allViewedHidden' : 'panel.clean') }}</p>
                  </div>
                  <div v-for="group in cardGroups" :key="group.kind" :data-kind="group.kind">
                    <h4 v-if="group.header" :ref="measure" v-bind="group.header" class="m-0 flex items-center justify-between pb-1 pt-3 text-xs font-medium text-ui-text-muted"><span>{{ t(`panel.changeKind.${group.kind}`) }}</span><span>{{ group.count }}</span></h4>
                    <div v-for="{ row: change, key, attrs } in group.rows" :key="key" :ref="measure" v-bind="attrs" class="flow-root">
                      <GitDiffCard
                        :ref="(instance) => rememberCard(key, instance as { element: HTMLElement | null } | null)"
                        :change="change"
                        :repository-id="repository.id"
                        :expanded="isExpanded(key, change)"
                        :card="cards.get(key)"
                        :prepare="prepareDiff"
                        :connected="connected && enabled"
                        :panel-error="error"
                        :viewed="!!viewed[key]"
                        :view-mode="viewMode"
                        :wrap="wrap"
                        :can-view-file="canViewFile(change)"
                        :prompt="cardPrompt(key, change)"
                        @toggle="toggleCard(repository.id, change)"
                        @ready="cardReady(key)"
                        @update:viewed="setViewed(repository.id, change, $event)"
                        @view="viewFile(repository.id, change)"
                      />
                    </div>
                  </div>
                </section>
              </div>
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
