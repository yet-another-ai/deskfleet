import { supportsProviderUsage, type ProviderDisplay } from "@deskfleet/client/providers"
import type { AgentProviderTemplateId } from "@deskfleet/protocol/provider"

export type SuperAgentUsageRole = "coordinator" | "executor"

export interface SuperAgentUsageChoice {
  id: string
  name?: string
}

export interface SuperAgentUsageTarget {
  role: SuperAgentUsageRole
  providerId?: string
  /** Display name for the current window's selected provider, when selected. */
  name?: string
  icon?: string
  template?: AgentProviderTemplateId
  /** Whether the selected provider supports querying quota buckets. */
  supportsUsage: boolean
}

/**
 * Resolves the fixed two-card usage targets for the current SA window:
 * 1. coordinator (调度模型)
 * 2. executor (执行模型)
 *
 * Roles are never merged when both use the same provider, unsupported or
 * unselected roles are kept as cards, and providers from other tickets are
 * never collected.
 */
export function resolveSuperAgentUsageTargets(params: {
  coordinator?: SuperAgentUsageChoice
  executor?: SuperAgentUsageChoice
  configuredProviders: readonly ProviderDisplay[]
}): [SuperAgentUsageTarget, SuperAgentUsageTarget] {
  const configuredById = new Map(params.configuredProviders.map(provider => [provider.id, provider]))

  function resolveRole(role: SuperAgentUsageRole, choice?: SuperAgentUsageChoice): SuperAgentUsageTarget {
    const providerId = choice?.id || undefined
    const configured = providerId ? configuredById.get(providerId) : undefined
    return {
      role,
      providerId,
      name: choice?.name || configured?.name || providerId,
      icon: configured?.icon,
      template: configured?.template,
      supportsUsage: Boolean(providerId && configured && supportsProviderUsage(configured.template)),
    }
  }

  return [
    resolveRole("coordinator", params.coordinator),
    resolveRole("executor", params.executor),
  ]
}
