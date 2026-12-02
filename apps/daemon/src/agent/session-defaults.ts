import { randomUUID } from "node:crypto"
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import type { AgentActor } from "@deskfleet/protocol/agent"
import type { AgentConfiguration, AgentConfigurationSelection } from "@deskfleet/protocol/agent-configuration"
import {
  emptySessionDefaultsSnapshot,
  parseSessionDefaultsUpdate,
  parseStoredSessionDefaults,
  type SessionDefaults,
  type SessionDefaultsCategory,
  type SessionDefaultsSnapshot,
  type SessionDefaultsUpdate,
  type SessionDefaultsValidation,
} from "@deskfleet/protocol/session-defaults"
import type { SuperCoordinatorOptions } from "@deskfleet/protocol/super-agent"
import { validateCoordinatorProfile } from "../super-agent/profiles.ts"

export interface StoredUserSessionDefaults {
  defaults: SessionDefaults
  invalidReasons: Partial<Record<SessionDefaultsCategory, string>>
}

interface StoredFileShape {
  version: 1
  users: Record<string, SessionDefaults>
}

export interface SessionDefaultsProviderInfo {
  id: string
  name: string
  template?: string
}

export interface SessionDefaultsCapabilityDeps {
  providers: () => SessionDefaultsProviderInfo[]
  coordinatorOptions?: (providerId: string, model?: string) => Promise<SuperCoordinatorOptions>
  agentConfiguration: (
    params: { provider: string; model?: string; reasoningEffort?: string; mode?: string; cache?: boolean; includeMatrix?: boolean },
    actor: AgentActor,
  ) => Promise<AgentConfiguration | null>
  authorize?: (actor: AgentActor) => Promise<AgentActor>
}

export interface CreationDefaultsExplicit {
  provider: string
  model?: string
  reasoningEffort?: string
  mode?: string
  yolo?: boolean
  /**
   * When true, skip applying a default permission mode so AgentRuntime can
   * clamp via selectReadOnlyMode from the provider's live catalog.
   */
  readOnly?: boolean
}

export interface ResolvedCreationDefaults {
  selection: AgentConfigurationSelection
  yolo: boolean
}

export function actorDefaultsKey(actor: AgentActor): string | undefined {
  if (actor.kind === "user" && actor.userId) return `user:${actor.userId}`
  if (actor.kind === "local_token") return "local"
  return undefined
}

export function userDefaultsKey(userId: string): string {
  return `user:${userId}`
}

function emptyStored(): StoredUserSessionDefaults {
  return { defaults: {}, invalidReasons: {} }
}

function hasAnyDefaults(defaults: SessionDefaults): boolean {
  return Boolean(defaults.coordinator || defaults.executor || defaults.permissionMode || defaults.toolApproval)
}

function hasAnyReasons(reasons: Partial<Record<SessionDefaultsCategory, string>>): boolean {
  return Object.values(reasons).some(Boolean)
}

/**
 * Per-registration, per-user durable store for new-session defaults.
 * Persisted atomically in `<registration-dir>/session-defaults.json` with mode 0600.
 * Corrupted files or invalid entries fail closed and never silently enable auto-approval.
 */
export class SessionDefaultsStore {
  readonly #directory: string
  readonly #path: string
  readonly #users = new Map<string, StoredUserSessionDefaults>()
  readonly #listeners = new Set<() => void>()
  #corruptFile?: string
  #queue: Promise<unknown> = Promise.resolve()

  constructor(directory: string) {
    this.#directory = directory
    this.#path = join(directory, "session-defaults.json")
  }

  get path(): string { return this.#path }

  onChanged(listener: () => void): () => void {
    this.#listeners.add(listener)
    return () => { this.#listeners.delete(listener) }
  }

  async init(): Promise<void> {
    await mkdir(this.#directory, { recursive: true, mode: 0o700 })
    this.#users.clear()
    this.#corruptFile = undefined
    try {
      const raw = JSON.parse(await readFile(this.#path, "utf8")) as unknown
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
        this.#corruptFile = "Stored session defaults file is malformed; manual confirmation is enforced"
        return
      }
      const record = raw as Record<string, unknown>
      if (record.version !== 1 || !record.users || typeof record.users !== "object" || Array.isArray(record.users)) {
        this.#corruptFile = "Stored session defaults file has an unsupported schema; manual confirmation is enforced"
        return
      }
      for (const [key, entry] of Object.entries(record.users as Record<string, unknown>)) {
        if (!key || key.length > 512) continue
        this.#users.set(key, parseStoredSessionDefaults(entry))
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return
      this.#corruptFile = "Stored session defaults file could not be read; manual confirmation is enforced"
    }
  }

  getByKey(key: string | undefined): StoredUserSessionDefaults {
    if (!key) return emptyStored()
    if (this.#corruptFile) {
      return {
        defaults: {},
        invalidReasons: {
          coordinator: this.#corruptFile,
          executor: this.#corruptFile,
          permissionMode: this.#corruptFile,
          toolApproval: this.#corruptFile,
        },
      }
    }
    const found = this.#users.get(key)
    return found ? structuredClone(found) : emptyStored()
  }

  get(actor: AgentActor): StoredUserSessionDefaults {
    return this.getByKey(actorDefaultsKey(actor))
  }

  getForUser(userId: string): StoredUserSessionDefaults {
    return this.getByKey(userDefaultsKey(userId))
  }

  async applyUpdate(actor: AgentActor, update: SessionDefaultsUpdate): Promise<StoredUserSessionDefaults> {
    const key = actorDefaultsKey(actor)
    if (!key) throw new Error("An authenticated user or local session is required to change session defaults")
    return this.#serial(async () => {
      const current = this.#corruptFile ? emptyStored() : (this.#users.get(key) ?? emptyStored())
      const next: SessionDefaults = structuredClone(current.defaults)
      if (update.coordinator !== undefined) {
        if (update.coordinator === null) delete next.coordinator
        else next.coordinator = structuredClone(update.coordinator)
      }
      if (update.executor !== undefined) {
        if (update.executor === null) delete next.executor
        else next.executor = structuredClone(update.executor)
      }
      if (update.permissionMode !== undefined) {
        if (update.permissionMode === null) delete next.permissionMode
        else next.permissionMode = structuredClone(update.permissionMode)
      }
      if (update.toolApproval !== undefined) {
        if (update.toolApproval === null) delete next.toolApproval
        else next.toolApproval = update.toolApproval
      }
      const nextEntry: StoredUserSessionDefaults = { defaults: next, invalidReasons: {} }
      const nextUsers = new Map(this.#corruptFile ? [] : this.#users)
      if (hasAnyDefaults(next)) nextUsers.set(key, nextEntry)
      else nextUsers.delete(key)

      await this.#write(nextUsers)
      this.#corruptFile = undefined
      this.#users.clear()
      for (const [entryKey, entryValue] of nextUsers) this.#users.set(entryKey, entryValue)
      for (const listener of this.#listeners) listener()
      return structuredClone(nextEntry)
    })
  }

  #serial<T>(action: () => Promise<T>): Promise<T> {
    const pending = this.#queue.catch(() => {}).then(action)
    this.#queue = pending
    return pending
  }

  async #write(users: Map<string, StoredUserSessionDefaults>): Promise<void> {
    await mkdir(this.#directory, { recursive: true, mode: 0o700 })
    const serializedUsers: Record<string, SessionDefaults> = {}
    for (const [key, entry] of users) {
      if (hasAnyDefaults(entry.defaults)) serializedUsers[key] = entry.defaults
    }
    const payload: StoredFileShape = { version: 1, users: serializedUsers }
    const temporary = `${this.#path}.${randomUUID()}.tmp`
    try {
      await writeFile(temporary, JSON.stringify(payload, null, 2), { mode: 0o600, flush: true })
      await rename(temporary, this.#path)
    } finally {
      await rm(temporary, { force: true })
    }
  }
}

async function readLiveProviderConfig(
  deps: Pick<SessionDefaultsCapabilityDeps, "agentConfiguration">,
  actor: AgentActor,
  provider: string,
  selection?: { model?: string; reasoningEffort?: string },
): Promise<AgentConfiguration | null> {
  try {
    return await deps.agentConfiguration({
      provider,
      ...(selection?.model ? { model: selection.model } : {}),
      ...(selection?.reasoningEffort ? { reasoningEffort: selection.reasoningEffort } : {}),
      cache: true,
      includeMatrix: false,
    }, actor)
  } catch {
    return null
  }
}

/**
 * Inspect stored defaults against the machine's current live providers & capabilities.
 * Never throws on stale configuration; instead reports exact invalid reasons and fails closed on toolApproval.
 */
export async function evaluateSessionDefaultsSnapshot(
  stored: StoredUserSessionDefaults,
  deps: Pick<SessionDefaultsCapabilityDeps, "providers" | "coordinatorOptions" | "agentConfiguration">,
  actor: AgentActor,
): Promise<SessionDefaultsSnapshot> {
  const { defaults } = stored
  const reasons: Partial<Record<SessionDefaultsCategory, string>> = { ...stored.invalidReasons }
  if (!hasAnyDefaults(defaults) && !hasAnyReasons(reasons)) return emptySessionDefaultsSnapshot()

  const configured = deps.providers()
  const providerSet = new Set(configured.map(provider => provider.id))

  // 1. Coordinator default
  if (defaults.coordinator) {
    if (!providerSet.has(defaults.coordinator.provider)) {
      reasons.coordinator = "The configured default coordinator provider is no longer available"
    } else if (defaults.coordinator.model || defaults.coordinator.reasoningEffort) {
      if (!deps.coordinatorOptions) {
        reasons.coordinator = "Coordinator model options are unavailable on this host"
      } else {
        try {
          const catalog = await deps.coordinatorOptions(defaults.coordinator.provider, defaults.coordinator.model)
          validateCoordinatorProfile({
            model: defaults.coordinator.model,
            reasoningEffort: defaults.coordinator.reasoningEffort,
          }, catalog)
        } catch (error) {
          reasons.coordinator = error instanceof Error ? error.message : String(error)
        }
      }
    }
  }

  // 2. Executor default
  let executorConfig: AgentConfiguration | null | undefined
  if (defaults.executor) {
    if (!providerSet.has(defaults.executor.provider)) {
      reasons.executor = "The configured default execution provider is no longer available"
    } else if (defaults.executor.model || defaults.executor.reasoningEffort) {
      executorConfig = await readLiveProviderConfig(deps, actor, defaults.executor.provider, {
        model: defaults.executor.model,
      })
      if (!executorConfig || executorConfig.provider.id !== defaults.executor.provider) {
        reasons.executor = "Could not verify the default execution provider capabilities"
      } else if (defaults.executor.model && !executorConfig.models?.options.some(option => option.id === defaults.executor!.model)) {
        reasons.executor = "The configured default execution model is no longer offered by this provider"
      } else if (defaults.executor.reasoningEffort) {
        const effortConfig = defaults.executor.model
          ? executorConfig
          : await readLiveProviderConfig(deps, actor, defaults.executor.provider)
        if (!effortConfig?.reasoningEfforts?.options.some(option => option.id === defaults.executor!.reasoningEffort)) {
          reasons.executor = "The configured default execution reasoning effort is no longer offered by this provider"
        }
      }
    }
  }

  // 3. Permission mode default
  if (defaults.permissionMode) {
    if (!providerSet.has(defaults.permissionMode.provider)) {
      reasons.permissionMode = "The provider for the default permission mode is no longer available"
    } else {
      const sameAsExecutor = defaults.executor?.provider === defaults.permissionMode.provider && !reasons.executor
      const config = sameAsExecutor && executorConfig !== undefined
        ? executorConfig
        : await readLiveProviderConfig(deps, actor, defaults.permissionMode.provider, sameAsExecutor ? {
            model: defaults.executor?.model,
            reasoningEffort: defaults.executor?.reasoningEffort,
          } : undefined)
      if (!config || config.provider.id !== defaults.permissionMode.provider
        || !config.modes?.options.some(option => option.id === defaults.permissionMode!.mode)) {
        reasons.permissionMode = "The configured default permission mode is no longer offered by this provider"
      }
    }
  }

  // 4. Tool approval default — fail closed whenever execution or permission defaults are stale or mismatched.
  if (defaults.toolApproval === "auto") {
    if (reasons.executor) {
      reasons.toolApproval = "Automatic tool approval is paused because the default execution provider is invalid; manual confirmation will be used"
    } else if (reasons.permissionMode) {
      reasons.toolApproval = "Automatic tool approval is paused because the default permission mode is invalid; manual confirmation will be used"
    } else if (defaults.executor && defaults.permissionMode && defaults.executor.provider !== defaults.permissionMode.provider) {
      reasons.toolApproval = "Automatic tool approval is paused because the default permission mode targets a different provider than the default executor"
    }
  }

  const validation: SessionDefaultsValidation = {
    coordinator: !reasons.coordinator,
    executor: !reasons.executor,
    permissionMode: !reasons.permissionMode,
    toolApproval: !reasons.toolApproval,
    ...(hasAnyReasons(reasons) ? { reasons } : {}),
  }

  return { defaults: structuredClone(defaults), validation }
}

/**
 * Validate and persist an update from `_deskfleet/session-defaults/set`.
 * All options are strictly verified against live capabilities before saving.
 */
export async function updateSessionDefaults(
  store: SessionDefaultsStore,
  rawUpdate: unknown,
  deps: SessionDefaultsCapabilityDeps,
  actor: AgentActor,
): Promise<SessionDefaultsSnapshot> {
  const update = parseSessionDefaultsUpdate(rawUpdate)
  const authority = (update.permissionMode !== undefined || update.toolApproval !== undefined) && deps.authorize
    ? await deps.authorize(actor)
    : actor

  const configured = deps.providers()
  const providerSet = new Set(configured.map(provider => provider.id))
  const current = store.get(authority)
  const effectiveExecutor = update.executor === undefined
    ? current.defaults.executor
    : update.executor ?? undefined
  const effectivePermissionMode = update.permissionMode === undefined
    ? current.defaults.permissionMode
    : update.permissionMode ?? undefined
  const effectiveToolApproval = update.toolApproval === undefined
    ? current.defaults.toolApproval
    : update.toolApproval ?? undefined

  if (update.coordinator) {
    if (!providerSet.has(update.coordinator.provider)) {
      throw new Error("Unknown coordinator provider for this machine")
    }
    if (update.coordinator.model || update.coordinator.reasoningEffort) {
      if (!deps.coordinatorOptions) throw new Error("Coordinator model options are unavailable on this machine")
      const options = await deps.coordinatorOptions(update.coordinator.provider, update.coordinator.model)
      validateCoordinatorProfile({
        model: update.coordinator.model,
        reasoningEffort: update.coordinator.reasoningEffort,
      }, options)
    }
  }

  let validatedExecutorConfig: AgentConfiguration | null | undefined
  if (update.executor) {
    if (!providerSet.has(update.executor.provider)) {
      throw new Error("Unknown execution provider for this machine")
    }
    if (update.executor.model || update.executor.reasoningEffort) {
      const config = await deps.agentConfiguration({
        provider: update.executor.provider,
        ...(update.executor.model ? { model: update.executor.model } : {}),
        cache: true,
        includeMatrix: false,
      }, authority)
      validatedExecutorConfig = config
      if (!config || config.provider.id !== update.executor.provider) {
        throw new Error("Could not load capabilities for the selected execution provider")
      }
      if (update.executor.model && !config.models?.options.some(option => option.id === update.executor!.model)) {
        throw new Error("The selected execution Agent does not offer this model")
      }
      if (update.executor.reasoningEffort && !config.reasoningEfforts?.options.some(option => option.id === update.executor!.reasoningEffort)) {
        throw new Error("The selected execution Agent does not offer this reasoning effort")
      }
    }
  }

  if (update.permissionMode) {
    if (!providerSet.has(update.permissionMode.provider)) {
      throw new Error("Unknown provider for default permission mode")
    }
    const matchingExecutor = effectiveExecutor?.provider === update.permissionMode.provider ? effectiveExecutor : undefined
    const config = matchingExecutor && validatedExecutorConfig && validatedExecutorConfig.provider.id === update.permissionMode.provider
      ? validatedExecutorConfig
      : await deps.agentConfiguration({
          provider: update.permissionMode.provider,
          ...(matchingExecutor?.model ? { model: matchingExecutor.model } : {}),
          ...(matchingExecutor?.reasoningEffort ? { reasoningEffort: matchingExecutor.reasoningEffort } : {}),
          cache: true,
          includeMatrix: false,
        }, authority)
    if (!config || config.provider.id !== update.permissionMode.provider
      || !config.modes?.options.some(option => option.id === update.permissionMode!.mode)) {
      throw new Error("The execution Agent does not offer this permission mode")
    }
  }

  // Prevent enabling default auto-approval on top of stale or mismatched stored execution/permission defaults.
  if (update.toolApproval === "auto" && effectiveToolApproval === "auto") {
    if (effectiveExecutor && !providerSet.has(effectiveExecutor.provider)) {
      throw new Error("Update or clear the unavailable default execution provider before enabling automatic tool approval")
    }
    if (effectivePermissionMode) {
      if (!providerSet.has(effectivePermissionMode.provider)) {
        throw new Error("Update or clear the unavailable default permission mode before enabling automatic tool approval")
      }
      if (effectiveExecutor && effectiveExecutor.provider !== effectivePermissionMode.provider) {
        throw new Error("Default permission mode must match the default execution provider before enabling automatic tool approval")
      }
      const config = await deps.agentConfiguration({
        provider: effectivePermissionMode.provider,
        ...(effectiveExecutor?.provider === effectivePermissionMode.provider && effectiveExecutor.model ? { model: effectiveExecutor.model } : {}),
        cache: true,
        includeMatrix: false,
      }, authority)
      if (!config || config.provider.id !== effectivePermissionMode.provider
        || !config.modes?.options.some(option => option.id === effectivePermissionMode.mode)) {
        throw new Error("The configured default permission mode is no longer valid; update or clear it before enabling automatic tool approval")
      }
    }
  }

  const saved = await store.applyUpdate(authority, update)
  return evaluateSessionDefaultsSnapshot(saved, deps, authority)
}

/**
 * Resolve effective session creation defaults with strict precedence and fail-closed safety:
 * - Unconfigured defaults preserve original behavior with zero extra capability probes.
 * - Explicit per-creation parameters ALWAYS take precedence (including explicit `yolo: false`).
 * - Stale/invalid execution or permission defaults drop the invalid setting and force `yolo` off (fail closed).
 */
export async function resolveCreationDefaults(
  stored: StoredUserSessionDefaults,
  explicit: CreationDefaultsExplicit,
  deps: Pick<SessionDefaultsCapabilityDeps, "providers" | "agentConfiguration">,
  actor: AgentActor,
): Promise<ResolvedCreationDefaults> {
  const baseSelection: AgentConfigurationSelection = {
    ...(explicit.model !== undefined ? { model: explicit.model } : {}),
    ...(explicit.reasoningEffort !== undefined ? { reasoningEffort: explicit.reasoningEffort } : {}),
    ...(explicit.mode !== undefined ? { mode: explicit.mode } : {}),
  }

  const { defaults, invalidReasons } = stored
  if (!hasAnyDefaults(defaults) && !hasAnyReasons(invalidReasons)) {
    return { selection: baseSelection, yolo: explicit.yolo === true }
  }

  const providerSet = new Set(deps.providers().map(provider => provider.id))
  const executorProviderConfigured = !defaults.executor || providerSet.has(defaults.executor.provider)
  const executorStale = Boolean(invalidReasons.executor) || !executorProviderConfigured

  let effectiveModel = explicit.model
  let effectiveEffort = explicit.reasoningEffort
  let effectiveMode = explicit.mode
  let liveConfig: AgentConfiguration | null | undefined

  const getConfig = async (model?: string) => {
    if (liveConfig !== undefined && model === undefined) return liveConfig
    const config = await readLiveProviderConfig(deps, actor, explicit.provider, model ? { model } : undefined)
    if (model === undefined) liveConfig = config
    return config
  }

  // Apply default execution model & reasoning effort only when provider matches and config is live-valid.
  if (!executorStale && defaults.executor && defaults.executor.provider === explicit.provider) {
    const wantsDefaultModel = effectiveModel === undefined && defaults.executor.model !== undefined
    const wantsDefaultEffort = effectiveEffort === undefined && defaults.executor.reasoningEffort !== undefined
      && (explicit.model === undefined || explicit.model === defaults.executor.model)

    if (wantsDefaultModel || wantsDefaultEffort) {
      const targetModel = wantsDefaultModel ? defaults.executor.model : effectiveModel
      const config = await getConfig(targetModel)
      if (config && config.provider.id === explicit.provider) {
        if (wantsDefaultModel && config.models?.options.some(option => option.id === defaults.executor!.model)) {
          effectiveModel = defaults.executor.model
        }
        const modelMatches = effectiveModel === defaults.executor.model || (!defaults.executor.model && explicit.model === undefined)
        if (wantsDefaultEffort && modelMatches && config.reasoningEfforts?.options.some(option => option.id === defaults.executor!.reasoningEffort)) {
          effectiveEffort = defaults.executor.reasoningEffort
        }
      }
    }
  }

  // Apply default permission mode only when provider matches and mode is live-verified.
  // Read-only investigations leave mode unset so AgentRuntime.selectReadOnlyMode can clamp.
  let permissionModeApplied = false
  let permissionModeFailed = Boolean(invalidReasons.permissionMode)
  if (defaults.permissionMode && explicit.readOnly !== true) {
    if (!providerSet.has(defaults.permissionMode.provider)) {
      permissionModeFailed = true
    } else if (explicit.mode === undefined) {
      if (defaults.permissionMode.provider === explicit.provider) {
        const config = await readLiveProviderConfig(deps, actor, explicit.provider, {
          ...(effectiveModel ? { model: effectiveModel } : {}),
          ...(effectiveEffort ? { reasoningEffort: effectiveEffort } : {}),
        })
        if (config && config.provider.id === explicit.provider
          && config.modes?.options.some(option => option.id === defaults.permissionMode!.mode)) {
          effectiveMode = defaults.permissionMode.mode
          permissionModeApplied = true
        } else {
          permissionModeFailed = true
        }
      } else {
        // Default permission mode targets a different provider; cannot enforce it on this provider.
        permissionModeFailed = true
      }
    }
  }

  // Resolve tool approval: explicit choice always wins; default "auto" strictly fails closed on any invalid state.
  let yolo: boolean
  if (explicit.yolo !== undefined) {
    yolo = explicit.yolo
  } else if (defaults.toolApproval === "auto") {
    const permissionConstraintSatisfied = !defaults.permissionMode
      || explicit.mode !== undefined
      || explicit.readOnly === true
      || (permissionModeApplied && !permissionModeFailed)
    yolo = !invalidReasons.toolApproval && !executorStale && !permissionModeFailed && permissionConstraintSatisfied
  } else {
    yolo = false
  }

  return {
    selection: {
      ...(effectiveModel !== undefined ? { model: effectiveModel } : {}),
      ...(effectiveEffort !== undefined ? { reasoningEffort: effectiveEffort } : {}),
      ...(effectiveMode !== undefined ? { mode: effectiveMode } : {}),
    },
    yolo,
  }
}

/**
 * Resolve effective default execution provider for new sessions / rooms.
 * Returns undefined when unset or when the configured provider is no longer available.
 */
export function resolveDefaultExecutorProvider(
  stored: StoredUserSessionDefaults,
  configured: readonly SessionDefaultsProviderInfo[],
): string | undefined {
  if (stored.invalidReasons.executor || !stored.defaults.executor) return undefined
  return configured.find(provider => provider.id === stored.defaults.executor!.provider)?.id
}

/**
 * Resolve effective default coordinator provider and model/effort overrides for Super Agent.
 * Returns undefined when unset or when the configured provider is no longer available.
 */
export function resolveDefaultCoordinator(
  stored: StoredUserSessionDefaults,
  configured: readonly SessionDefaultsProviderInfo[],
): { provider: SessionDefaultsProviderInfo; overrides: { model?: string; reasoningEffort?: string } } | undefined {
  if (stored.invalidReasons.coordinator || !stored.defaults.coordinator) return undefined
  const provider = configured.find(item => item.id === stored.defaults.coordinator!.provider)
  if (!provider) return undefined
  return {
    provider,
    overrides: {
      ...(stored.defaults.coordinator.model ? { model: stored.defaults.coordinator.model } : {}),
      ...(stored.defaults.coordinator.reasoningEffort ? { reasoningEffort: stored.defaults.coordinator.reasoningEffort } : {}),
    },
  }
}
