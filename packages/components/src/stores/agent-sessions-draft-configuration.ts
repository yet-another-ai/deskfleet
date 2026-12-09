import type { SessionDefaultsSnapshot, SessionDefaultsUpdate } from "@deskfleet/protocol/session-defaults"
import type { SuperCoordinatorOptions } from "@deskfleet/protocol/super-agent"
import { useLocalStorage } from "@vueuse/core"
import { computed, ref } from "vue"
import { effectiveDefaultYolo, resolveSessionDefaultsForDraft } from "../services/session-defaults-draft.ts"
import type { AgentCall, AgentSelection } from "./agent-sessions-shared.ts"
import type { useProvidersStore } from "./providers.ts"

/** The new-Session draft's Agent choices, seeded from session defaults until the user overrides them. */
export function useAgentDraftConfiguration(providers: ReturnType<typeof useProvidersStore>, call: AgentCall) {
  const draftConfiguration = useLocalStorage<AgentSelection>("deskfleet.agent-configuration", { provider: "codex" })
  const sessionDefaults = ref<SessionDefaultsSnapshot | null>(null)
  const sessionDefaultsLoaded = ref(false)
  const draftYoloOverride = ref<boolean | null>(null)
  const draftExplicitProvider = ref(false)
  const draftExplicitFields = ref<Partial<Record<"model" | "reasoningEffort" | "mode", boolean>>>({})
  const draftYolo = computed<boolean>({
    get: () => draftYoloOverride.value !== null ? draftYoloOverride.value : effectiveDefaultYolo(sessionDefaults.value, providers.selectedId),
    set: value => { draftYoloOverride.value = value },
  })
  function applySessionDefaultsToDraft(snapshot: SessionDefaultsSnapshot | null): void {
    const resolved = resolveSessionDefaultsForDraft({
      snapshot,
      availableProviders: providers.providers,
      selectedProviderId: providers.selectedId,
      currentDraft: draftConfiguration.value,
      overrides: { provider: draftExplicitProvider.value, fields: draftExplicitFields.value },
    })
    if (resolved.nextProviderId !== undefined) providers.selectedId = resolved.nextProviderId
    if (resolved.nextDraft !== undefined) draftConfiguration.value = resolved.nextDraft
  }
  function markDraftOverride(kind: "provider" | "model" | "reasoningEffort" | "mode"): void {
    if (kind === "provider") { draftExplicitProvider.value = true; draftExplicitFields.value = {}; return }
    draftExplicitFields.value = { ...draftExplicitFields.value, [kind]: true }
  }
  function resetDraftOverrides(): void {
    draftYoloOverride.value = null; draftExplicitProvider.value = false; draftExplicitFields.value = {}
  }
  async function loadSessionDefaults(options?: { strict?: boolean }): Promise<SessionDefaultsSnapshot | null> {
    try {
      const snapshot = await call("_deskfleet/session-defaults/get", {})
      sessionDefaults.value = snapshot
      sessionDefaultsLoaded.value = true
      applySessionDefaultsToDraft(snapshot)
      return snapshot
    } catch (reason) {
      if (options?.strict) throw reason
      sessionDefaults.value = null
      sessionDefaultsLoaded.value = true
      return null
    }
  }
  async function saveSessionDefaults(update: SessionDefaultsUpdate): Promise<SessionDefaultsSnapshot> {
    const snapshot = await call("_deskfleet/session-defaults/set", update)
    sessionDefaults.value = snapshot
    sessionDefaultsLoaded.value = true
    applySessionDefaultsToDraft(snapshot)
    return snapshot
  }
  async function coordinatorOptions(provider: string, model?: string): Promise<SuperCoordinatorOptions> {
    return call("_deskfleet/session-defaults/coordinator-options", { provider, ...(model ? { model } : {}) })
  }
  return {
    draftConfiguration, draftYolo, draftYoloOverride, sessionDefaults, sessionDefaultsLoaded,
    applySessionDefaultsToDraft, markDraftOverride, resetDraftOverrides, loadSessionDefaults, saveSessionDefaults, coordinatorOptions,
  }
}
