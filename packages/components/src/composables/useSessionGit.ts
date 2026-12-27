import { useDebounceFn, useDocumentVisibility, watchImmediate } from "@vueuse/core"
import { computed, onScopeDispose, ref, shallowRef, toValue, watch, type MaybeRefOrGetter } from "vue"
import type { GitChangeKind, GitChangesMode, GitDiffRequest, GitFileChange, GitFileDiff, GitStatusSnapshot } from "@deskfleet/protocol/git"
import { gitDiffCardKey, type GitDiffCard } from "../components/details/git-diff-card.ts"
import { useAgentSessionsStore } from "../stores/agent-sessions.ts"

const message = (reason: unknown) => reason instanceof Error ? reason.message : String(reason)

// GitFileDiff is flat. Compare the actual response, including context and
// request flags, without serializing large patches or rebuilding unchanged views.
function sameDiff(previous: GitFileDiff | null, next: GitFileDiff): boolean {
  if (!previous) return false
  const keys = Object.keys(previous) as (keyof GitFileDiff)[]
  return keys.length === Object.keys(next).length && keys.every(key => Object.hasOwn(next, key) && previous[key] === next[key])
}

export { gitDiffCardKey, type GitDiffCard }

interface SessionGitOptions {
  ignoreWhitespace?: MaybeRefOrGetter<boolean>
  includeContext?: MaybeRefOrGetter<boolean>
}

/** Inspect only the visible Session context; filesystem changes need no agent events. */
export function useSessionGit(
  sessionId: MaybeRefOrGetter<string>,
  enabled: MaybeRefOrGetter<boolean>,
  mode: MaybeRefOrGetter<GitChangesMode> = "base",
  options: SessionGitOptions = {},
) {
  const agents = useAgentSessionsStore()
  const ignoreWhitespace = computed(() => toValue(options.ignoreWhitespace) === true)
  const includeContext = computed(() => toValue(options.includeContext) === true)
  const snapshot = shallowRef<GitStatusSnapshot | null>(null)
  const loading = ref(false)
  const error = ref<string | null>(null)
  const connected = computed(() => agents.state === "connected")
  const cards = shallowRef<ReadonlyMap<string, GitDiffCard>>(new Map())
  let generation = 0
  let disposed = false
  let unsubscribe: (() => void) | undefined
  let attaching: Promise<void> | undefined
  let pending: Promise<void> | undefined
  let dirty = false
  let forceNext = false
  let watchError: string | null = null
  const queuedCards = new Set<string>()
  const pendingCards = new Map<string, object>()
  const scheduleRefresh = useDebounceFn(() => {
    if (!attaching) return readStatus()
  }, 300, { maxWait: 2_000 })
  const visibility = useDocumentVisibility()

  function active(): boolean { return !disposed && toValue(enabled) && !!toValue(sessionId) && visibility.value !== "hidden" }
  function writeCards(next: ReadonlyMap<string, GitDiffCard>): void { cards.value = next }
  function putCard(key: string, card: GitDiffCard): void {
    const next = new Map(cards.value)
    next.set(key, card)
    writeCards(next)
  }
  function dropCard(key: string): void {
    queuedCards.delete(key)
    if (!cards.value.has(key)) return
    const next = new Map(cards.value)
    next.delete(key)
    writeCards(next)
  }
  function clearCards(): void {
    queuedCards.clear()
    pendingCards.clear()
    writeCards(new Map())
  }

  // Status invalidations can arrive faster than a large diff. Keep one
  // waiter per open card and let independent status reads finish immediately.
  function queueCard(key: string): void {
    queuedCards.add(key)
    pumpCards()
  }
  function pumpCards(): void {
    if (!active()) return
    for (const key of queuedCards) {
      if (pendingCards.size >= 3) break
      if (pendingCards.has(key)) continue
      queuedCards.delete(key)
      const card = cards.value.get(key)
      if (!card) continue
      const token = {}
      pendingCards.set(key, token)
      void readCard(key, card.request, token)
    }
  }
  async function readCard(key: string, request: GitDiffRequest, token: object): Promise<void> {
    function publish(error: string | null, result?: GitFileDiff): void {
      const latest = cards.value.get(key)
      if (disposed || pendingCards.get(key) !== token || latest?.request !== request || queuedCards.has(key)) return
      const diff = result && !sameDiff(latest.diff, result) ? result : latest.diff
      if (!latest.loading && latest.error === error && latest.diff === diff) return
      putCard(key, { request, diff, loading: false, error })
    }
    try { publish(null, await agents.gitDiff(request)) }
    catch (reason) { publish(message(reason)) }
    finally {
      if (pendingCards.get(key) === token) {
        pendingCards.delete(key)
        pumpCards()
      }
    }
  }

  function diffRequest(repositoryId: string, path: string, kind: GitChangeKind): GitDiffRequest {
    return {
      sessionId: toValue(sessionId),
      repositoryId,
      path,
      kind,
      mode: toValue(mode),
      ...(ignoreWhitespace.value ? { ignoreWhitespace: true } : {}),
      ...(includeContext.value ? { includeContext: true } : {}),
    }
  }

  function expand(repositoryId: string, change: GitFileChange): void {
    const key = gitDiffCardKey(repositoryId, change.path, change.kind)
    if (cards.value.has(key)) return
    const request = diffRequest(repositoryId, change.path, change.kind)
    putCard(key, { request, diff: null, loading: true, error: null })
    queueCard(key)
  }

  function collapse(repositoryId: string, path: string, kind: GitChangeKind): void {
    dropCard(gitDiffCardKey(repositoryId, path, kind))
  }

  function readStatus(force = false): Promise<void> {
    if (!active()) return Promise.resolve()
    if (pending) {
      if (force) { dirty = true; forceNext = true }
      return pending
    }
    force ||= forceNext
    forceNext = false
    dirty = false
    const id = toValue(sessionId)
    const currentMode = toValue(mode)
    loading.value = !snapshot.value
    let request!: Promise<void>
    request = (async () => {
      try {
        const result = await agents.gitStatus(id, force, currentMode)
        if (disposed || pending !== request) return
        snapshot.value = result
        error.value = watchError
        for (const card of [...cards.value.values()]) {
          const repository = result.repositories.find(value => value.id === card.request.repositoryId)
          const key = gitDiffCardKey(card.request.repositoryId, card.request.path, card.request.kind)
          const changesIncomplete = repository ? (repository.changesIncomplete ?? Boolean(repository.error)) : false
          if (repository && !changesIncomplete && !repository.changes.some(change => change.path === card.request.path && change.kind === card.request.kind)) collapse(card.request.repositoryId, card.request.path, card.request.kind)
          else queueCard(key)
        }
      } catch (reason) {
        if (!disposed && pending === request) error.value = message(reason)
      } finally {
        if (!disposed && pending === request) {
          loading.value = false
          pending = undefined
          if (dirty && active() && !scheduleRefresh.isPending.value) void readStatus()
        }
      }
    })()
    pending = request
    return request
  }

  function detach(): void {
    generation++
    unsubscribe?.()
    unsubscribe = undefined
    attaching = undefined
    pending = undefined
    dirty = false
    forceNext = false
    scheduleRefresh.cancel()
    queuedCards.clear()
    pendingCards.clear()
    loading.value = false
  }

  function attach(force = false): Promise<void> {
    if (!active()) return Promise.resolve()
    if (attaching) return attaching
    if (unsubscribe) return readStatus(force)
    const current = generation
    const id = toValue(sessionId)
    loading.value = !snapshot.value
    watchError = null
    const request = (async () => {
      try {
        const stop = await agents.watchGit(id, detail => {
          if (disposed || current !== generation || !active()) return
          watchError = detail ?? null
          if (detail) error.value = detail
          dirty = true
          void scheduleRefresh()
        })
        if (disposed || current !== generation || !active()) { stop(); return }
        unsubscribe = stop
      } catch (reason) {
        if (!disposed && current === generation) watchError = message(reason)
      } finally {
        if (!disposed && current === generation) {
          attaching = undefined
          // Install observation first so edits during the initial read are retained.
          await readStatus(force)
        }
      }
    })()
    attaching = request
    return request
  }

  async function refresh(): Promise<void> {
    scheduleRefresh.cancel()
    if (attaching) await attaching
    if (watchError) detach()
    if (!unsubscribe) await attach(true)
    else await readStatus(true)
  }

  watchImmediate([() => toValue(sessionId), () => toValue(enabled)], () => {
    detach()
    clearCards()
    snapshot.value = null
    error.value = null
    watchError = null
    void attach()
  })
  watch(() => toValue(mode), () => {
    pending = undefined
    dirty = false
    forceNext = false
    scheduleRefresh.cancel()
    clearCards()
    snapshot.value = null
    error.value = watchError
    if (!attaching) void readStatus()
  })
  function refreshCardRequests(): void {
    for (const [key, card] of cards.value) {
      const request = diffRequest(card.request.repositoryId, card.request.path, card.request.kind)
      if (request.ignoreWhitespace === card.request.ignoreWhitespace && request.includeContext === card.request.includeContext) continue
      putCard(key, { ...card, request, loading: true, error: null })
      queueCard(key)
    }
  }
  watch([ignoreWhitespace, includeContext], refreshCardRequests)
  watch(connected, value => {
    if (!value) detach()
    else if (!attaching) void attach()
  })
  watch(visibility, () => {
    detach()
    void attach()
  })
  onScopeDispose(() => {
    disposed = true
    detach()
    clearCards()
  })
  const changes = computed(() => {
    let additions = 0, deletions = 0, files = 0
    for (const repo of snapshot.value?.repositories ?? []) {
      if (repo.error) continue
      for (const change of repo.changes) {
        additions += change.additions ?? 0
        deletions += change.deletions ?? 0
        files++
      }
    }
    return { additions, deletions, files }
  })
  return { snapshot, changes, loading, error, connected, cards, expand, collapse, refresh }
}
