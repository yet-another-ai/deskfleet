import type { AgentEvent, AgentRun, AgentSessionRecord, AgentSnapshot } from "@deskfleet/protocol/agent"
import { agentComposerCatalog, agentConfiguration as normalizeAgentConfiguration } from "@deskfleet/protocol/agent-configuration"
import { isSubagentNotification } from "@deskfleet/protocol/agent-session-scope"
import type { AgentConfiguration, AgentConfigurationParams } from "@deskfleet/client/agent-configuration"
import { ref, type Ref } from "vue"
import { sequenceCompare, type AgentCall, type AgentMutation, type AgentSelection } from "./agent-sessions-shared.ts"
import type { useProvidersStore } from "./providers.ts"

interface AgentSessionConfigurationOptions {
  providers: ReturnType<typeof useProvidersStore>
  sessions: Ref<Record<string, AgentSessionRecord>>
  call: AgentCall
  mutation: AgentMutation
  snapshotReceived(snapshot: AgentSnapshot): void
}

/** Per-Session Agent configuration and command catalogs, fenced by event sequence and Agent switches. */
export function useAgentSessionConfiguration({ providers, sessions, call, mutation, snapshotReceived }: AgentSessionConfigurationOptions) {
  const configurations = ref<Record<string, AgentConfiguration>>({})
  const configurationReads = new Map<string, Promise<AgentConfiguration>>()
  const agentConfigurationReads = new Map<string, { provider: string; workspaceId?: string; reading: Promise<AgentConfiguration> }>()
  const configurationSequences = new Map<string, string>()
  // A provider switch invalidates reads and merges started for the previous Agent.
  const configurationEpochs = new Map<string, number>()
  const commandSequences = new Map<string, string>()
  const unclassifiedCommands = new Map<string, Parameters<typeof agentComposerCatalog>[0]>()

  function projectCommands(sessionId: string, commands: Parameters<typeof agentComposerCatalog>[0]): void {
    const current = configurations.value[sessionId]
    const providerId = sessions.value[sessionId]?.provider ?? current?.provider.id
    const provider = providers.providers.find(provider => provider.id === providerId)
    configurations.value[sessionId] = {
      ...(current ?? normalizeAgentConfiguration([], { id: providerId ?? "", name: provider?.name ?? providerId ?? "" })),
      ...(provider ? agentComposerCatalog(commands, provider.template) : { commands: [], skills: [] }),
    }
    if (provider) unclassifiedCommands.delete(sessionId)
    else unclassifiedCommands.set(sessionId, commands)
  }
  /** Retry catalogs that arrived before their provider's template was known. */
  function classifyPendingCommands(): void {
    for (const [sessionId, commands] of unclassifiedCommands) projectCommands(sessionId, commands)
  }
  /** Project a newly committed journal event onto the Session's configuration and command catalog. */
  function configurationEventReceived(event: AgentEvent): void {
    if (event.kind === "run" && (event.payload as AgentRun).state === "starting"
      && sequenceCompare(event.seq, commandSequences.get(event.sessionId) ?? "0") > 0) {
      const current = configurations.value[event.sessionId]
      if (current) configurations.value[event.sessionId] = { ...current, commands: [], skills: [] }
      unclassifiedCommands.delete(event.sessionId)
      commandSequences.set(event.sessionId, event.seq)
    }
    if (event.kind === "acp" && "update" in event.payload && !isSubagentNotification(event.payload) && event.payload.update.sessionUpdate === "config_option_update"
      && sequenceCompare(event.seq, configurationSequences.get(event.sessionId) ?? "0") > 0) {
      const providerId = sessions.value[event.sessionId]?.provider ?? configurations.value[event.sessionId]?.provider.id
      const provider = providers.providers.find(provider => provider.id === providerId)
      configurations.value[event.sessionId] = { ...configurations.value[event.sessionId], ...normalizeAgentConfiguration(event.payload.update.configOptions, providerId ? {
        id: providerId, name: provider?.name ?? configurations.value[event.sessionId]?.provider.name ?? providerId,
      } : undefined) }
      configurationSequences.set(event.sessionId, event.seq)
    }
    if (event.kind === "acp" && "update" in event.payload && !isSubagentNotification(event.payload) && event.payload.update.sessionUpdate === "available_commands_update"
      && sequenceCompare(event.seq, commandSequences.get(event.sessionId) ?? "0") > 0) {
      projectCommands(event.sessionId, event.payload.update.availableCommands)
      commandSequences.set(event.sessionId, event.seq)
    }
  }
  function forgetConfiguration(sessionId: string): void {
    delete configurations.value[sessionId]
    configurationSequences.delete(sessionId)
  }

  function agentConfigurationReadKey(params: Omit<AgentConfigurationParams, "release">): string {
    const selectionKey = (selection?: { model?: string; reasoningEffort?: string; mode?: string; configValues?: Record<string, string | boolean> }) => {
      if (!selection) return null
      const configValues = selection.configValues
        ? Object.entries(selection.configValues).sort(([a], [b]) => a.localeCompare(b))
        : null
      return [selection.model ?? null, selection.reasoningEffort ?? null, selection.mode ?? null, configValues]
    }
    return JSON.stringify([
      params.provider, params.workspaceId ?? null, Boolean(params.composer),
      Boolean(params.cache), params.includeMatrix !== false, Boolean(params.preview),
      selectionKey(params), selectionKey(params.restore),
    ])
  }
  function agentConfiguration(params: Omit<AgentConfigurationParams, "release">): Promise<AgentConfiguration> {
    const run = async (): Promise<AgentConfiguration> => {
      const result = await call("_deskfleet/agent/configuration", params)
      if (!result) throw new Error("Agent configuration is unavailable")
      return result
    }
    if (params.refresh) {
      for (const [entryKey, entry] of agentConfigurationReads) {
        if (entry.provider === params.provider && entry.workspaceId === params.workspaceId) {
          agentConfigurationReads.delete(entryKey)
        }
      }
      return run()
    }
    if (params.probeId) return run()
    const key = agentConfigurationReadKey(params)
    const current = agentConfigurationReads.get(key)
    if (current) return current.reading
    const reading = run().finally(() => {
      if (agentConfigurationReads.get(key)?.reading === reading) agentConfigurationReads.delete(key)
    })
    agentConfigurationReads.set(key, { provider: params.provider, workspaceId: params.workspaceId, reading })
    return reading
  }
  function clearAgentConfigurationReads(): void {
    agentConfigurationReads.clear()
  }
  async function releaseAgentConfiguration(params: { provider: string; workspaceId?: string; probeId: string }): Promise<void> {
    await call("_deskfleet/agent/configuration", { ...params, release: true })
  }

  function configurationEpoch(sessionId: string): number {
    return configurationEpochs.get(sessionId) ?? 0
  }
  function emptyConfiguration(providerId: string | undefined): AgentConfiguration {
    const id = providerId ?? ""
    return normalizeAgentConfiguration([], { id, name: providers.providers.find(provider => provider.id === id)?.name ?? id })
  }
  function mergeConfiguration(sessionId: string, result: AgentConfiguration, sequence: string | undefined, commands: string | undefined, epoch: number): AgentConfiguration {
    const expected = sessions.value[sessionId]?.provider
    // A response for the replaced Agent must not overwrite the new provider's state,
    // including when its request started before the switch was confirmed.
    if (epoch !== configurationEpoch(sessionId) || expected !== undefined && result.provider.id !== expected) {
      const latest = configurations.value[sessionId]
      return latest && (expected === undefined || latest.provider.id === expected) ? latest : emptyConfiguration(expected)
    }
    const latest = configurations.value[sessionId]
    const catalog = commands === commandSequences.get(sessionId) ? result : latest ?? result
    if (catalog === result) unclassifiedCommands.delete(sessionId)
    configurations.value[sessionId] = {
      ...(sequence === configurationSequences.get(sessionId) ? result : latest ?? result),
      commands: catalog.commands, skills: catalog.skills,
    }
    return configurations.value[sessionId]!
  }
  function sessionConfiguration(sessionId: string, composer = false): Promise<AgentConfiguration> {
    const epoch = configurationEpoch(sessionId)
    const key = `${sessionId}:${epoch}:${composer}`
    const current = configurationReads.get(key)
    if (current) return current
    const sequence = configurationSequences.get(sessionId)
    const commands = commandSequences.get(sessionId)
    const reading = call("_deskfleet/session/configuration", { sessionId, ...(composer ? { composer } : {}) })
      .then(result => mergeConfiguration(sessionId, result, sequence, commands, epoch))
      .finally(() => { configurationReads.delete(key) })
    configurationReads.set(key, reading)
    return reading
  }
  async function configureSession(sessionId: string, choices: Omit<AgentSelection, "provider">): Promise<AgentConfiguration> {
    const epoch = configurationEpoch(sessionId)
    const sequence = configurationSequences.get(sessionId)
    const commands = commandSequences.get(sessionId)
    const result = await mutation("_deskfleet/session/configure", { sessionId, ...choices })
    return mergeConfiguration(sessionId, result, sequence, commands, epoch)
  }
  /** Replace a stopped Session's Agent; its previous conversation context is not transferred. */
  async function switchAgent(sessionId: string, provider: string): Promise<void> {
    // Fence reads that started before the user confirmed the replacement.
    configurationEpochs.set(sessionId, configurationEpoch(sessionId) + 1)
    snapshotReceived(await mutation("_deskfleet/session/switch-agent", { sessionId, provider }))
    // The previous Agent's catalog and command list do not describe the replacement.
    // Keep values already projected from the new provider's live events.
    if (configurations.value[sessionId]?.provider.id !== provider) {
      delete configurations.value[sessionId]
      configurationSequences.delete(sessionId)
      commandSequences.delete(sessionId)
      unclassifiedCommands.delete(sessionId)
    }
  }
  return {
    configurations, classifyPendingCommands, configurationEventReceived, forgetConfiguration,
    agentConfiguration, clearAgentConfigurationReads, releaseAgentConfiguration, sessionConfiguration, configureSession, switchAgent,
  }
}
