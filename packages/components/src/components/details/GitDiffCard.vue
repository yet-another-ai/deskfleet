<script setup lang="ts">
import type { DiffFile } from "@git-diff-view/vue"
import { computed, ref, shallowRef, watch } from "vue"
import { useI18n } from "vue-i18n"
import type { GitFileChange, GitFileDiff } from "@deskfleet/protocol/git"
import UiButton from "../common/UiButton.vue"
import type { GitDiffCard } from "./git-diff-card.ts"
import type { GitDiffCollapseReason } from "./git-diff-review.ts"
import type { useGitDiffWorker } from "./useGitDiffWorker.ts"
import GitDiffCardHeader from "./GitDiffCardHeader.vue"
import GitDiffView from "./GitDiffView.vue"

const props = withDefaults(defineProps<{
  change: GitFileChange
  repositoryId: string
  expanded: boolean
  card?: GitDiffCard
  prepare?: ReturnType<typeof useGitDiffWorker>
  connected: boolean
  panelError: string | null
  viewed?: boolean
  viewMode?: "unified" | "split"
  wrap?: boolean
  canViewFile?: boolean
  prompt?: GitDiffCollapseReason
}>(), {
  viewed: false,
  viewMode: "unified",
  wrap: false,
  canViewFile: true,
})
const emit = defineEmits<{ toggle: []; "update:viewed": [value: boolean]; view: []; ready: [] }>()
const { t } = useI18n()
const element = ref<HTMLElement | null>(null)
const rendered = shallowRef<{ diff: GitFileDiff; file?: DiffFile | null }>()
const source = computed(() => props.expanded ? props.card?.diff : null)
watch(source, (diff, _, onCleanup) => {
  if (!diff) {
    rendered.value = undefined
    return
  }
  if (!props.prepare || diff.binary || !diff.patch) {
    rendered.value = { diff }
    return
  }
  // Keep the previous patch and its line numbers together during a refresh.
  const cancel = props.prepare(diff, file => {
    rendered.value = { diff, file }
  })
  if (cancel) onCleanup(cancel)
}, { immediate: true })
watch(() => rendered.value?.file, (file, _, onCleanup) => {
  if (file) onCleanup(() => file.clear())
}, { flush: "post", immediate: true })
const loading = computed(() => !props.card || props.card.loading || Boolean(source.value && source.value !== rendered.value?.diff))
// A virtual row can remount with a cached diff and never enter a loading state.
watch(() => props.expanded && !!element.value && !loading.value, ready => {
  if (ready) emit("ready")
}, { flush: "post" })
defineExpose({ element })
</script>

<template>
  <article
    ref="element"
    class="mb-2 flex flex-col overflow-clip rounded-md border border-ui-border bg-ui-surface"
    :data-git-path="change.path"
    :data-git-kind="change.kind"
    :data-git-diff="expanded ? change.kind : undefined"
    :data-git-collapsed-reason="!expanded ? prompt : undefined"
    :data-git-viewed="viewed ? 'true' : undefined"
  >
    <GitDiffCardHeader
      :change="change"
      :repository-id="repositoryId"
      :expanded="expanded"
      :viewed="viewed"
      :can-view="canViewFile"
      :prompt="prompt"
      @toggle="emit('toggle')"
      @update:viewed="emit('update:viewed', $event)"
      @view="emit('view')"
    />
    <div
      v-if="!expanded && prompt"
      class="flex items-center justify-between gap-3 px-3 py-2 text-xs text-ui-text-muted"
      data-git-diff-prompt
    >
      <span class="min-w-0 break-words">{{ t(`panel.collapseReason.${prompt}`) }}</span>
      <UiButton variant="default" size="sm" :label="t('panel.loadDiff')" data-git-load-diff @click="emit('toggle')">{{ t("panel.loadDiff") }}</UiButton>
    </div>
    <GitDiffView
      v-if="expanded"
      :diff="rendered?.diff ?? null"
      :diff-file="rendered?.file"
      :loading="loading"
      :error="card?.error || panelError"
      :connected="connected"
      :view-mode="viewMode"
      :wrap="wrap"
    />
  </article>
</template>
