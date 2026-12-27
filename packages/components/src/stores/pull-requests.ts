import { CentralRequestError } from "@deskfleet/client/request-diagnostics"
import { withCentralRequestTrigger } from "@deskfleet/client/reporting-central"
import { useDocumentVisibility, useEventBus, useIntervalFn, useWindowFocus } from "@vueuse/core"
import { defineStore } from "pinia"
import { computed, hasInjectionContext, onScopeDispose, ref, shallowRef, watch } from "vue"
import type { CatalogSnapshot } from "@deskfleet/client/catalog"
import type { GithubAppSettings, GithubPullRequest } from "@deskfleet/client/central"
import { useAccountSession } from "../composables/useAccountSession.ts"
import { onReplicaEvent } from "../composables/useRegistrationSync.ts"
import { githubSettingsChanged } from "../services/github-settings-events.ts"
import { useFleetStore } from "./fleet.ts"

type Branch = NonNullable<CatalogSnapshot["githubBranches"]>[number]["repositories"][number]
type Session = { machineId: string; sessionId: string; count: number }
type FailureBackoff = { failures: number; retryAt: number }
const sessionKey = (machineId: string, sessionId: string) => JSON.stringify([machineId, sessionId])
const branchKey = (branch: Branch) => JSON.stringify([branch.repository, branch.headRepository, branch.branch])
const refreshInterval = 60_000
const inaccessibleBackoff = 15 * 60_000
const maxFailureBackoff = 30 * 60_000

const isForbidden = (error: unknown) => error instanceof CentralRequestError && error.diagnostics.status === 403

function failureBackoffMs(error: unknown, failures: number): number {
  const exponent = Math.min(failures, 10)
  if (isForbidden(error)) return Math.min(maxFailureBackoff, inaccessibleBackoff * 2 ** (exponent - 1))
  return Math.min(maxFailureBackoff, refreshInterval * 2 ** exponent)
}

/** Git identity comes from the machine catalog; only GitHub status is polled. */
export const usePullRequestsStore = defineStore("pull-requests", () => {
  const account = hasInjectionContext() ? useAccountSession() : undefined
  const automatic = account && withCentralRequestTrigger(account.central, "background")
  const fleet = useFleetStore()
  const visibility = useDocumentVisibility()
  const focused = useWindowFocus()
  const sessions = ref(new Map<string, Session>())
  const catalogs = shallowRef<Record<string, CatalogSnapshot>>({})
  const settings = shallowRef<GithubAppSettings | null>(null)
  const results = shallowRef<Record<string, { pullRequest: GithubPullRequest | null; checkedAt: number }>>({})
  const scope = computed(() => {
    const user = account?.account.value.user
    return user && account?.teamId.value ? JSON.stringify([account.account.value.serverUrl, user.id, account.teamId.value]) : undefined
  })
  const active = computed(() => !!scope.value && visibility.value !== "hidden" && sessions.value.size > 0)
  const authorized = computed(() => !!settings.value?.configured && settings.value.authorized && settings.value.actAsYou)
  const webhooksEnabled = computed(() => !!settings.value?.webhooksConfigured)
  const polling = computed(() => active.value && authorized.value && !webhooksEnabled.value)
  let generation = 0
  let disposed = false
  let settingsPending: Promise<boolean> | undefined
  const catalogPending = new Map<string, Promise<void>>()
  const catalogDirty = new Set<string>()
  const pullRequestPending = new Map<string, Promise<void>>()
  const failureBackoff = new Map<string, FailureBackoff>()

  function branches(machineId: string, sessionId: string): Branch[] {
    if (!account?.machines.value.some(machine => machine.id === machineId)) return []
    const catalog = machineId === fleet.targetId ? fleet.catalog : catalogs.value[machineId]
    return catalog?.githubBranches?.find(session => session.sessionId === sessionId)?.repositories ?? []
  }
  const requested = computed(() => {
    const values = new Map<string, Branch>()
    for (const session of sessions.value.values()) {
      for (const branch of branches(session.machineId, session.sessionId)) values.set(branchKey(branch), branch)
    }
    return values
  })

  function forSession(machineId: string, sessionId: string): GithubPullRequest[] {
    if (!scope.value || !authorized.value) return []
    const values = new Map<string, GithubPullRequest>()
    for (const branch of branches(machineId, sessionId)) {
      const pullRequest = results.value[branchKey(branch)]?.pullRequest
      if (pullRequest) values.set(pullRequest.url, pullRequest)
    }
    return [...values.values()]
  }

  function observe(machineId: string, sessionId: string): () => void {
    const key = sessionKey(machineId, sessionId)
    const existing = sessions.value.get(key)
    if (existing) existing.count++
    else sessions.value.set(key, { machineId, sessionId, count: 1 })
    return () => {
      const current = sessions.value.get(key)
      if (current && --current.count === 0) sessions.value.delete(key)
    }
  }

  async function readSettings(force: boolean): Promise<boolean> {
    if (!account || !active.value) return false
    if (settings.value && !force) return authorized.value
    if (settingsPending) return settingsPending
    const current = generation
    const request = (async () => {
      try {
        const value = await automatic!.githubSettings()
        if (current === generation && !disposed) {
          const loginChanged = !!settings.value?.login && settings.value.login !== value.login
          settings.value = value
          if (!authorized.value || loginChanged) { results.value = {}; failureBackoff.clear() }
        }
        return current === generation && !disposed && authorized.value
      } catch (error) {
        if (current === generation && !disposed && isForbidden(error)) {
          settings.value = null; results.value = {}; failureBackoff.clear()
        }
        return false
      } finally { if (current === generation) settingsPending = undefined }
    })()
    settingsPending = request
    return request
  }

  function invalidateCatalog(machineId: string): void {
    catalogDirty.add(machineId)
    const next = { ...catalogs.value }; delete next[machineId]; catalogs.value = next
  }

  function readCatalog(machineId: string): Promise<void> {
    if (!account || machineId === fleet.targetId || !active.value || !authorized.value || catalogs.value[machineId]
      || !account.machines.value.some(machine => machine.id === machineId)) return Promise.resolve()
    const pending = catalogPending.get(machineId)
    if (pending) return pending
    const current = generation
    const request = (async () => {
      do {
        catalogDirty.delete(machineId)
        const { snapshot } = await automatic!.catalog(account.teamId.value!, machineId)
        if (current !== generation || disposed || !account.machines.value.some(machine => machine.id === machineId)) return
        if (!catalogDirty.has(machineId)) catalogs.value = { ...catalogs.value, [machineId]: snapshot }
      } while (catalogDirty.has(machineId) && active.value)
    })().catch(() => {
      if (current === generation && !disposed) invalidateCatalog(machineId)
    }).finally(() => { if (catalogPending.get(machineId) === request) catalogPending.delete(machineId) })
    catalogPending.set(machineId, request)
    return request
  }

  function readPullRequest(key: string, branch: Branch, force: boolean): Promise<void> {
    const pending = pullRequestPending.get(key)
    if (pending) return pending
    const now = Date.now()
    const backoff = failureBackoff.get(key)
    if (backoff && now < backoff.retryAt) return Promise.resolve()
    const existing = results.value[key]
    const fresh = existing !== undefined && (webhooksEnabled.value ? existing.checkedAt > 0 : now - existing.checkedAt < refreshInterval)
    if (!account || !active.value || !authorized.value || !force && fresh) return Promise.resolve()
    const current = generation
    const [owner, repo] = branch.repository.split("/") as [string, string]
    const headOwner = branch.headRepository.split("/")[0]!
    const request = automatic!.githubPullRequest({ owner, repo, branch: branch.branch, headOwner }).then(({ pullRequest }) => {
      if (current === generation && !disposed && authorized.value) {
        failureBackoff.delete(key)
        results.value = { ...results.value, [key]: { pullRequest, checkedAt: Date.now() } }
      }
    }).catch(error => {
      if (current === generation && !disposed) {
        const failures = (failureBackoff.get(key)?.failures ?? 0) + 1
        const failedAt = Date.now()
        failureBackoff.set(key, { failures, retryAt: failedAt + failureBackoffMs(error, failures) })
        if (isForbidden(error)) {
          const next = { ...results.value }; delete next[key]; results.value = next
        }
      }
    }).finally(() => { if (pullRequestPending.get(key) === request) pullRequestPending.delete(key) })
    pullRequestPending.set(key, request)
    return request
  }

  async function refresh(force = true): Promise<void> {
    if (!active.value) return
    const current = generation
    if (!await readSettings(force) || current !== generation || !active.value || !authorized.value) return
    await Promise.all([...new Set([...sessions.value.values()].map(session => session.machineId))].map(machineId => readCatalog(machineId)))
    if (current !== generation || !active.value || !authorized.value) return
    await Promise.all([...requested.value].map(([key, branch]) => readPullRequest(key, branch, force)))
  }

  watch(scope, () => {
    generation++; settingsPending = undefined; catalogPending.clear(); catalogDirty.clear(); pullRequestPending.clear(); failureBackoff.clear()
    settings.value = null; results.value = {}; catalogs.value = {}
  }, { flush: "sync" })
  watch(() => JSON.stringify([scope.value, account?.machines.value.map(machine => machine.id), [...sessions.value.keys()], [...requested.value.keys()]]), () => { void refresh(false) }, { immediate: true })
  const interval = useIntervalFn(() => { void refresh() }, refreshInterval, { immediate: false })
  watch(polling, value => {
    if (value) interval.resume()
    else interval.pause()
  }, { immediate: true })
  watch(active, value => {
    if (value) void refresh(!webhooksEnabled.value)
  }, { immediate: true })
  watch(focused, value => { if (value && !webhooksEnabled.value) void refresh() })
  watch(() => account?.machines.value.map(machine => machine.id), machineIds => {
    for (const machineId of new Set([...Object.keys(catalogs.value), ...catalogPending.keys()])) {
      if (!machineIds?.includes(machineId)) invalidateCatalog(machineId)
    }
  })
  useEventBus(githubSettingsChanged).on(event => {
    if (event.central !== account?.central) return
    const loginChanged = !!settings.value?.login && settings.value.login !== event.settings.login
    generation++; settingsPending = undefined; catalogPending.clear(); pullRequestPending.clear(); failureBackoff.clear()
    settings.value = event.settings
    if (!authorized.value || loginChanged) results.value = {}
    void refresh(false)
  })
  const unsubscribe = account && onReplicaEvent(account, event => {
    if (event.type === "catalogChanged" && event.teamId === account.teamId.value) {
      invalidateCatalog(event.machineId)
      let hasMachineSession = false
      for (const session of sessions.value.values()) {
        if (session.machineId === event.machineId) { hasMachineSession = true; break }
      }
      if (hasMachineSession) {
        void readCatalog(event.machineId).then(() => refresh(false))
      }
    } else if (event.type === "githubPullRequestChanged") {
      const targetRepo = `${event.owner}/${event.repo}`.toLowerCase()
      const targetHeadOwner = event.headOwner.toLowerCase()
      const current = generation
      for (const [key, branch] of requested.value) {
        if (branch.repository.toLowerCase() !== targetRepo
          || branch.headRepository.split("/")[0]!.toLowerCase() !== targetHeadOwner
          || branch.branch !== event.branch) continue
        failureBackoff.delete(key)
        const pending = pullRequestPending.get(key)
        if (active.value) {
          if (pending) void pending.finally(() => { if (current === generation && !disposed) void readPullRequest(key, branch, true) })
          else void readPullRequest(key, branch, true)
        } else {
          const existing = results.value[key]
          if (existing) results.value = { ...results.value, [key]: { ...existing, checkedAt: 0 } }
        }
      }
    } else if (event.type === "connection" && event.connected) {
      for (const machineId of new Set([...Object.keys(catalogs.value), ...catalogPending.keys()])) invalidateCatalog(machineId)
      void refresh()
    } else if (event.type === "accountChanged") { failureBackoff.clear(); void refresh() }
  })
  onScopeDispose(() => { disposed = true; generation++; unsubscribe?.() })
  return { forSession, observe, refresh }
})
