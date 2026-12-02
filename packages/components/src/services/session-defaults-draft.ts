import type { SessionDefaultsSnapshot } from "@deskfleet/protocol/session-defaults"

export interface DraftSelectionShape {
  provider: string
  model?: string
  reasoningEffort?: string
  mode?: string
  configValues?: Record<string, string | boolean>
}

export interface DraftOverrideFlags {
  provider: boolean
  fields: Partial<Record<"model" | "reasoningEffort" | "mode", boolean>>
}

/**
 * Determine whether new classic sessions should default to auto-approve (YOLO)
 * for the selected provider, failing closed whenever validation or permission mode fails.
 */
export function effectiveDefaultYolo(
  snapshot: SessionDefaultsSnapshot | null,
  providerId: string | undefined,
): boolean {
  if (!snapshot || snapshot.defaults.toolApproval !== "auto" || !snapshot.validation.toolApproval) return false
  if (snapshot.defaults.permissionMode) {
    if (!snapshot.validation.permissionMode || !providerId || snapshot.defaults.permissionMode.provider !== providerId) {
      return false
    }
  }
  return true
}

/**
 * Resolve draft provider and configuration changes from persisted session defaults
 * without overwriting explicit per-creation overrides or unconfigured behavior.
 */
export function resolveSessionDefaultsForDraft(params: {
  snapshot: SessionDefaultsSnapshot | null
  availableProviders: readonly { id: string }[]
  selectedProviderId: string
  currentDraft: DraftSelectionShape
  overrides: DraftOverrideFlags
}): { nextProviderId?: string; nextDraft?: DraftSelectionShape } {
  const { snapshot, availableProviders, selectedProviderId, currentDraft, overrides } = params
  if (!snapshot) return {}
  const { defaults, validation } = snapshot
  if (!defaults.executor && !defaults.permissionMode) return {}

  let nextProviderId: string | undefined
  if (
    !overrides.provider
    && validation.executor
    && defaults.executor?.provider
    && availableProviders.some(provider => provider.id === defaults.executor!.provider)
  ) {
    nextProviderId = defaults.executor.provider
  }

  const targetProvider = nextProviderId ?? (selectedProviderId || (validation.executor ? defaults.executor?.provider : undefined))
  if (!targetProvider) return { ...(nextProviderId ? { nextProviderId } : {}) }

  const executorApplies = validation.executor && defaults.executor?.provider === targetProvider
  const modeApplies = validation.permissionMode && defaults.permissionMode?.provider === targetProvider
  if (!executorApplies && !modeApplies) return { ...(nextProviderId ? { nextProviderId } : {}) }

  const base: DraftSelectionShape = currentDraft.provider === targetProvider
    ? { ...currentDraft }
    : { provider: targetProvider }

  if (executorApplies && defaults.executor) {
    if (!overrides.fields.model && defaults.executor.model !== undefined) {
      base.model = defaults.executor.model
    }
    if (
      !overrides.fields.reasoningEffort
      && defaults.executor.reasoningEffort !== undefined
      && (base.model === undefined || base.model === defaults.executor.model)
    ) {
      base.reasoningEffort = defaults.executor.reasoningEffort
    }
  }
  if (modeApplies && defaults.permissionMode && !overrides.fields.mode) {
    base.mode = defaults.permissionMode.mode
  }

  return {
    ...(nextProviderId ? { nextProviderId } : {}),
    nextDraft: base,
  }
}
