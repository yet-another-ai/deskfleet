import { computed, reactive, ref, watch } from "vue"
import type { AgentQuotaItem } from "@deskfleet/client/agent-configuration"
import { useAgentSessionsStore } from "../../stores/agent-sessions.ts"
import { useProvidersStore } from "../../stores/providers.ts"

const LOCAL_USAGE_TTL_MS = 60_000

export interface AgentProviderUsageState {
  items: AgentQuotaItem[] | null
  loading: boolean
  error: string | null
}

export interface AgentProviderUsageTargetInput {
  providerId?: string
  supportsUsage: boolean
  prefetch?: boolean
}

function errorMessage(reason: unknown): string {
  return reason instanceof Error ? reason.message : String(reason)
}

/** Reads and caches quota buckets for one configured Agent provider via the shared store. */
export function useAgentProviderUsage(
  providerId: () => string,
  open: () => boolean,
  prefetch: () => boolean = () => false,
) {
  const agents = useAgentSessionsStore()
  const providers = useProvidersStore()
  const items = ref<AgentQuotaItem[] | null>(null)
  const loading = ref(false)
  const error = ref<string | null>(null)
  let requestId = 0
  let loadedAt = 0

  async function load(force = false): Promise<void> {
    const id = providerId()
    if (!force) {
      const cached = agents.cachedAgentUsage?.(id) ?? null
      if (cached !== null) {
        items.value = cached
        error.value = null
        loading.value = false
        loadedAt = Date.now()
        return
      }
    }
    const token = ++requestId
    loading.value = true
    error.value = null
    try {
      const quota = await (force ? agents.agentUsage(id, { force: true }) : agents.agentUsage(id))
      if (token === requestId) {
        items.value = quota
        loadedAt = Date.now()
      }
    } catch (reason) {
      if (token === requestId) error.value = errorMessage(reason)
    } finally {
      if (token === requestId) loading.value = false
    }
  }

  watch(
    () => [providerId(), open(), prefetch(), providers.revision] as const,
    ([id, isOpen, shouldPrefetch, revision], previous) => {
      const providerChanged = Boolean(previous && id !== previous[0])
      const revisionChanged = Boolean(previous && previous[3] !== undefined && revision !== previous[3])
      if (providerChanged || revisionChanged) {
        requestId++
        const cached = agents.cachedAgentUsage?.(id) ?? null
        items.value = cached
        error.value = null
        loading.value = false
        loadedAt = cached === null ? 0 : Date.now()
      } else if ((isOpen && !previous?.[1]) || (shouldPrefetch && !previous?.[2])) {
        const cached = agents.cachedAgentUsage?.(id) ?? null
        if (cached !== null) {
          if (cached !== items.value) items.value = cached
          error.value = null
          loadedAt = Date.now()
        } else if (items.value !== null && !loading.value && Date.now() - loadedAt >= LOCAL_USAGE_TTL_MS) {
          items.value = null
        }
      }
      if ((isOpen || shouldPrefetch) && items.value === null && !loading.value && (!error.value || (isOpen && !previous?.[1]))) {
        void load()
      }
    },
    { immediate: true },
  )

  return { items, loading, error, load }
}

/**
 * Reads and caches quota buckets for distinct usage-capable providers selected in a SA window.
 * Unsupported or unselected targets are never queried, and shared coordinator/executor provider IDs
 * share one deduplicated read while keeping independent role cards in the UI.
 */
export function useAgentProviderUsageMap(
  targets: () => readonly AgentProviderUsageTargetInput[],
  open: () => boolean,
  prefetch: () => boolean = () => false,
) {
  const agents = useAgentSessionsStore()
  const providers = useProvidersStore()
  const states = reactive<Record<string, AgentProviderUsageState>>({})
  const meta = new Map<string, { requestId: number; loadedAt: number }>()

  function fetchableTargets(): { providerId: string; prefetch: boolean }[] {
    const byId = new Map<string, { providerId: string; prefetch: boolean }>()
    for (const target of targets()) {
      if (!target.supportsUsage || !target.providerId) continue
      const existing = byId.get(target.providerId)
      if (existing) {
        existing.prefetch = existing.prefetch || Boolean(target.prefetch)
      } else {
        byId.set(target.providerId, { providerId: target.providerId, prefetch: Boolean(target.prefetch) })
      }
    }
    return [...byId.values()]
  }

  function ensureEntry(id: string): AgentProviderUsageState {
    if (!states[id]) {
      const cached = agents.cachedAgentUsage?.(id) ?? null
      states[id] = { items: cached, loading: false, error: null }
      meta.set(id, { requestId: 0, loadedAt: cached === null ? 0 : Date.now() })
    }
    return states[id]
  }

  function stateOf(id?: string): AgentProviderUsageState {
    if (!id) return { items: null, loading: false, error: null }
    return states[id] ?? { items: agents.cachedAgentUsage?.(id) ?? null, loading: false, error: null }
  }

  async function load(id: string, force = false): Promise<void> {
    const entry = ensureEntry(id)
    const tracking = meta.get(id)!
    if (!force) {
      const cached = agents.cachedAgentUsage?.(id) ?? null
      if (cached !== null) {
        entry.items = cached
        entry.error = null
        entry.loading = false
        tracking.loadedAt = Date.now()
        return
      }
    }
    const token = ++tracking.requestId
    entry.loading = true
    entry.error = null
    try {
      const quota = await (force ? agents.agentUsage(id, { force: true }) : agents.agentUsage(id))
      if (meta.get(id)?.requestId === token && states[id] === entry) {
        entry.items = quota
        tracking.loadedAt = Date.now()
      }
    } catch (reason) {
      if (meta.get(id)?.requestId === token && states[id] === entry) {
        entry.error = errorMessage(reason)
      }
    } finally {
      if (meta.get(id)?.requestId === token && states[id] === entry) {
        entry.loading = false
      }
    }
  }

  const targetSignature = computed(() => fetchableTargets().map(item => `${item.providerId}:${item.prefetch ? 1 : 0}`).join(","))

  watch(
    () => [targetSignature.value, open(), prefetch(), providers.revision] as const,
    ([, isOpen, shouldPrefetch, revision], previous) => {
      const current = fetchableTargets()
      const currentIds = new Set(current.map(item => item.providerId))
      for (const id of Object.keys(states)) {
        if (!currentIds.has(id)) {
          const tracking = meta.get(id)
          if (tracking) tracking.requestId++
          meta.delete(id)
          delete states[id]
        }
      }

      const revisionChanged = Boolean(previous && previous[3] !== undefined && revision !== previous[3])
      const openedNow = Boolean(isOpen && !previous?.[1])
      const prefetchedNow = Boolean(shouldPrefetch && !previous?.[2])

      for (const target of current) {
        const entry = ensureEntry(target.providerId)
        const tracking = meta.get(target.providerId)!
        if (revisionChanged) {
          tracking.requestId++
          const cached = agents.cachedAgentUsage?.(target.providerId) ?? null
          entry.items = cached
          entry.error = null
          entry.loading = false
          tracking.loadedAt = cached === null ? 0 : Date.now()
        } else if (openedNow || (prefetchedNow && target.prefetch)) {
          const cached = agents.cachedAgentUsage?.(target.providerId) ?? null
          if (cached !== null) {
            if (cached !== entry.items) entry.items = cached
            entry.error = null
            tracking.loadedAt = Date.now()
          } else if (entry.items !== null && !entry.loading && Date.now() - tracking.loadedAt >= LOCAL_USAGE_TTL_MS) {
            entry.items = null
          }
        }
        const wantLoad = isOpen || (shouldPrefetch && target.prefetch)
        if (wantLoad && entry.items === null && !entry.loading && (!entry.error || openedNow)) {
          void load(target.providerId)
        }
      }
    },
    { immediate: true },
  )

  const anyLoading = computed(() => fetchableTargets().some(item => states[item.providerId]?.loading))
  return { stateOf, load, anyLoading }
}
