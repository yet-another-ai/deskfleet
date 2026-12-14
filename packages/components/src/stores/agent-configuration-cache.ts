import { defineStore } from "pinia"
import { toRaw, watch } from "vue"
import { agentConfigurationSelection, cachedAgentConfiguration, type AgentConfiguration, type AgentConfigurationSelection } from "@deskfleet/client/agent-configuration"
import { useProvidersStore } from "./providers.ts"
import { useFleetStore } from "./fleet.ts"

interface Target { provider: string; workspaceId?: string }
interface Epoch { generation: number; directory?: string }
interface Entry { workspaceId?: string; configuration: AgentConfiguration; defaults: boolean; expiresAt: number }
export const configurationLifetimeMs = 60_000

export function hasAgentSelection(choices: AgentConfigurationSelection): boolean {
  return choices.model !== undefined || choices.reasoningEffort !== undefined || choices.mode !== undefined
    || Object.keys(choices.configValues ?? {}).length > 0
}

function sameSelection(a: AgentConfigurationSelection, b: AgentConfigurationSelection): boolean {
  return a.model === b.model && a.reasoningEffort === b.reasoningEffort && a.mode === b.mode
    && Object.keys(a.configValues ?? {}).length === Object.keys(b.configValues ?? {}).length
    && Object.entries(a.configValues ?? {}).every(([id, value]) => b.configValues?.[id] === value)
}

/** Machine runtimes own separate Pinia instances; matrices also belong to one Workspace and settings revision. */
export const useAgentConfigurationCacheStore = defineStore("agent-configuration-cache", () => {
  const providers = useProvidersStore()
  const fleet = useFleetStore()
  const entries = new Map<string, Entry>()
  let generation = 0
  function workspaceDirectory(workspaceId?: string): string | undefined {
    return workspaceId === undefined ? undefined : fleet.catalog?.workspaces.find(workspace => workspace.id === workspaceId)
      ?.worktrees.find(worktree => worktree.sessionId === undefined)?.directories[0]?.path
  }
  const key = (target: Target) => JSON.stringify([target.provider, target.workspaceId, workspaceDirectory(target.workspaceId)])

  watch(() => providers.revision, (revision, previous) => {
    // The first registry snapshot can arrive after a configuration request starts.
    if (previous !== undefined && revision !== undefined && revision !== previous) {
      generation++
      entries.clear()
    }
  }, { flush: "sync" })

  watch(() => fleet.catalog?.workspaces.map(workspace => [workspace.id,
    workspace.worktrees.find(worktree => worktree.sessionId === undefined)?.directories[0]?.path] as const), (directories, previous) => {
    if (!directories || !previous) return
    const current = new Map(directories)
    for (const [workspaceId, path] of previous) {
      if (path === undefined || path === current.get(workspaceId)) continue
      for (const [key, entry] of entries) if (entry.workspaceId === workspaceId) entries.delete(key)
    }
  }, { flush: "sync" })

  function epoch(target: Target): Epoch { return { generation, directory: workspaceDirectory(target.workspaceId) } }
  function current(target: Target, captured: Epoch): boolean {
    return captured.generation === generation && (captured.directory === undefined || captured.directory === workspaceDirectory(target.workspaceId))
  }
  function remember(target: Target, configuration: AgentConfiguration, captured: Epoch, defaults = false): void {
    if (!current(target, captured) || configuration.provider.id !== target.provider || configuration.selectionPending) return
    const now = Date.now()
    for (const [id, entry] of entries) if (entry.expiresAt <= now) entries.delete(id)
    entries.set(key(target), { workspaceId: target.workspaceId, configuration: toRaw(configuration), defaults, expiresAt: now + configurationLifetimeMs })
  }
  function expiresAt(target: Target): number { return entries.get(key(target))?.expiresAt ?? 0 }
  function read(target: Target, current: AgentConfiguration | undefined, choices: AgentConfigurationSelection, composer = false): AgentConfiguration | undefined {
    const entry = entries.get(key(target))
    if (!entry || entry.expiresAt <= Date.now()) return undefined
    const { matrix } = entry.configuration
    // A compact reply confirms one selection, never a transition or another draft's defaults.
    if (!matrix) {
      if (current && !composer || composer && (!entry.configuration.commands || !entry.configuration.skills)) return undefined
      if (entry.defaults && !hasAgentSelection(choices) || sameSelection(agentConfigurationSelection(entry.configuration), choices)) {
        return structuredClone(entry.configuration)
      }
      return undefined
    }
    const configuration = cachedAgentConfiguration(matrix, current?.provider.id === target.provider ? toRaw(current) : undefined, choices)
    if (!configuration || composer && (configuration.commands === undefined || configuration.skills === undefined)) return undefined
    return { ...configuration, matrix }
  }
  function forget(target: Target): void { entries.delete(key(target)) }

  return { remember, read, forget, epoch, current, workspaceDirectory, expiresAt }
})
