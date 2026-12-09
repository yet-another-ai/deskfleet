import type { AgentQuotaItem } from "@deskfleet/client/agent-configuration"
import type { AgentCall } from "./agent-sessions-shared.ts"

const USAGE_CACHE_TTL_MS = 60_000

/** Short-lived per-provider quota cache; clearing it discards in-flight results. */
export function useAgentUsageCache(call: AgentCall) {
  const usageCache = new Map<string, { items: AgentQuotaItem[]; expiresAt: number }>()
  const usageReads = new Map<string, Promise<AgentQuotaItem[]>>()
  let usageGeneration = 0
  function clearUsageCache(): void {
    usageGeneration++
    usageCache.clear()
    usageReads.clear()
  }
  function cachedAgentUsage(provider: string): AgentQuotaItem[] | null {
    const cached = usageCache.get(provider)
    return cached && cached.expiresAt > Date.now() ? cached.items : null
  }
  function agentUsage(provider: string, options?: { force?: boolean }): Promise<AgentQuotaItem[]> {
    if (!options?.force) {
      const cached = cachedAgentUsage(provider)
      if (cached !== null) return Promise.resolve(cached)
      const inflight = usageReads.get(provider)
      if (inflight) return inflight
    }
    const generation = usageGeneration
    const reading = call("_deskfleet/agent/usage", { provider })
      .then(items => {
        if (generation === usageGeneration) {
          usageCache.set(provider, { items, expiresAt: Date.now() + USAGE_CACHE_TTL_MS })
        }
        return items
      })
      .finally(() => {
        if (usageReads.get(provider) === reading) usageReads.delete(provider)
      })
    usageReads.set(provider, reading)
    return reading
  }
  return { agentUsage, cachedAgentUsage, clearUsageCache }
}
