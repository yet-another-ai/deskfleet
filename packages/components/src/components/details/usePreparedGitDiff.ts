import type { DiffFile } from "@git-diff-view/vue"
import { computed, ref, shallowRef, toValue, watch, type MaybeRefOrGetter } from "vue"
import type { GitFileDiff } from "@deskfleet/protocol/git"
import { diffCollapseReason, largeDiffPayload, type DiffCollapseCandidate, type GitDiffCollapseReason } from "./git-diff-review.ts"
import type { useGitDiffWorker } from "./useGitDiffWorker.ts"

/**
 * Prepare syntax-highlighted `DiffFile` instances off the UI main thread via
 * `useGitDiffWorker()`, folding large, generated/lockfile, and deleted text
 * diffs behind `collapseReason` by default until `forceLoad` is set, and
 * releasing `DiffFile` pools when replaced or unmounted.
 */
export function usePreparedGitDiff(
  source: MaybeRefOrGetter<GitFileDiff | null | undefined>,
  options?: {
    prepare?: ReturnType<typeof useGitDiffWorker>
    collapsible?: MaybeRefOrGetter<boolean>
    change?: MaybeRefOrGetter<DiffCollapseCandidate | null | undefined>
    resetKey?: MaybeRefOrGetter<string | null | undefined>
  },
) {
  const prepare = options?.prepare
  const forceLoad = ref(false)
  const identity = computed(() => {
    const explicit = toValue(options?.resetKey)
    if (explicit !== undefined) return explicit ?? ""
    const diff = toValue(source)
    if (diff) return `${diff.repositoryId}\0${diff.kind}\0${diff.path}`
    const change = toValue(options?.change)
    return change ? `${change.status}\0${change.path ?? ""}` : ""
  })
  let lastIdentity = ""
  watch(identity, next => {
    if (!next) {
      forceLoad.value = false
      lastIdentity = ""
      return
    }
    if (lastIdentity && next !== lastIdentity) forceLoad.value = false
    lastIdentity = next
  }, { immediate: true })

  const collapseReason = computed<GitDiffCollapseReason | undefined>(() => {
    if (!(toValue(options?.collapsible) ?? true) || forceLoad.value) return undefined
    const diff = toValue(source)
    if (diff?.binary) return undefined
    const change = toValue(options?.change)
    if (change) {
      const byChange = diffCollapseReason(change)
      if (byChange) return byChange
    } else if (diff) {
      const byPath = diffCollapseReason({ status: "modified", path: diff.path })
      if (byPath) return byPath
    }
    return diff && largeDiffPayload(diff) ? "large" : undefined
  })

  const activeSource = computed(() => collapseReason.value ? null : (toValue(source) ?? null))
  const rendered = shallowRef<{ diff: GitFileDiff; file?: DiffFile | null }>()
  watch(activeSource, (diff, _, onCleanup) => {
    if (!diff) {
      rendered.value = undefined
      return
    }
    if (!prepare || diff.binary || !diff.patch) {
      rendered.value = { diff }
      return
    }
    // Keep the previous patch and its line numbers together during a refresh.
    const cancel = prepare(diff, file => {
      rendered.value = { diff, file }
    })
    if (cancel) onCleanup(cancel)
  }, { immediate: true })
  watch(() => rendered.value?.file, (file, _, onCleanup) => {
    if (file) onCleanup(() => file.clear())
  }, { flush: "post", immediate: true })
  const preparing = computed(() => {
    const current = activeSource.value
    return Boolean(current && current !== rendered.value?.diff)
  })
  return { rendered, preparing, collapseReason, forceLoad }
}
