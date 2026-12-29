import { Deferred } from "@deskfleet/client/core/deferred"
import { computed, onScopeDispose, ref, toRef, watch, type Ref } from "vue"
import { agentConfigurationSelection, type AgentConfiguration } from "@deskfleet/client/agent-configuration"
import { isMachineUnreachableError } from "@deskfleet/client/request-diagnostics"
import { useAgentSessionsStore, type AgentSelection } from "../../stores/agent-sessions.ts"
import { useProvidersStore } from "../../stores/providers.ts"
import { hasAgentSelection, useAgentConfigurationCacheStore } from "../../stores/agent-configuration-cache.ts"

type Choices = Omit<AgentSelection, "provider">
interface DraftRequest { id: number; choices: Choices; restore?: Choices; refresh: boolean; composer: boolean; preview: boolean; resolve(): void }
interface ConfigurationProbe {
  params: { provider: string; workspaceId?: string; probeId: string }
  pending?: Promise<AgentConfiguration>
  idle?: Deferred<void>
  next?: DraftRequest
  retired: boolean
}

/** Draft choices are local preferences; existing Sessions always use their live agent. */
export function useAgentConfiguration(target: () => { workspaceId?: string; sessionId?: string; providerId?: string }, draft?: Ref<AgentSelection>, open?: () => boolean) {
  const agents = useAgentSessionsStore()
  const providers = useProvidersStore()
  const cache = useAgentConfigurationCacheStore()
  const draftConfiguration = draft ?? toRef(agents, "draftConfiguration")
  const discovered = ref<AgentConfiguration | null>(null)
  const configuration = computed(() => target().sessionId ? agents.configurations[target().sessionId!] ?? null : discovered.value)
  const selection = computed(() => !target().sessionId && draftConfiguration.value.provider === target().providerId ? draftConfiguration.value : undefined)
  const expanded = ref(false)
  const loading = ref(false)
  const changing = ref(false)
  const error = ref<string | null>(null)
  const requestedModel = ref<string>()
  let requestId = 0
  let contextGeneration = 0
  let refreshingRequest: number | null = null
  let probe: ConfigurationProbe | undefined
  let confirmedTarget: { provider: string; workspaceId?: string } | undefined
  let confirmedUntil = 0

  function hasPopulatedControls(value: AgentConfiguration | null): boolean {
    return Boolean(
      value && (
        value.models?.options.length
        || value.reasoningEfforts?.options.length
        || value.modes?.options.length
        || value.configOptions?.length
      ),
    )
  }

  function retire(current = probe): void {
    if (!current || current.retired) return
    current.retired = true
    current.next?.resolve()
    current.next = undefined
    if (probe === current) probe = undefined
    // Discovery can follow a replacement immediately. Release still waits for the RPC.
    current.idle?.resolve()
    // HTTP requests can arrive out of order. Release only after this probe's
    // submitted request settles; skip releasing when the machine is already
    // unreachable since the daemon bounds probe cleanup on its own.
    void (current.pending ?? Promise.resolve()).then(
      () => agents.releaseAgentConfiguration(current.params),
      cause => isMachineUnreachableError(cause) ? undefined : agents.releaseAgentConfiguration(current.params),
    ).catch(() => {})
  }
  function newProbe(): ConfigurationProbe {
    const { workspaceId, providerId } = target()
    return probe = { params: { provider: providerId!, workspaceId, probeId: crypto.randomUUID() }, retired: false }
  }
  function confirm(result: AgentConfiguration, params: Pick<ConfigurationProbe["params"], "provider" | "workspaceId">): void {
    discovered.value = result
    confirmedTarget = { provider: params.provider, workspaceId: params.workspaceId }
    confirmedUntil = cache.expiresAt(params)
    draftConfiguration.value = {
      provider: result.provider.id,
      ...agentConfigurationSelection(result),
    }
  }
  function takeNext(current: ConfigurationProbe): DraftRequest | undefined {
    const request = current.next
    current.next = undefined
    return request
  }
  async function readDraft(current: ConfigurationProbe): Promise<void> {
    if (current.pending || current.retired || !current.next) return
    const request = takeNext(current)!
    const epoch = cache.epoch(current.params)
    const model = request.choices.model
    function active(): boolean {
      const latest = target()
      return request.id === requestId && !current.retired && !latest.sessionId && cache.current(current.params, epoch)
        && latest.providerId === current.params.provider && latest.workspaceId === current.params.workspaceId
    }
    function missingModel(result: AgentConfiguration): boolean {
      return model !== undefined && result.models?.currentValue !== model && !result.models?.options.some(choice => choice.id === model)
    }
    function showModels(result: AgentConfiguration): void {
      // A preview cannot seed a later edit, especially if a previously confirmed
      // model disappeared. Keep the preference until the user picks a replacement.
      confirmedTarget = undefined
      discovered.value = {
        provider: result.provider, models: result.models && { ...result.models, currentValue: model ?? result.models.currentValue },
        reasoningEfforts: null, modes: null, selectionPending: true,
        configOptions: result.configOptions?.filter(option => option.id === result.models?.id),
      }
    }
    async function read(): Promise<AgentConfiguration> {
      const params = { ...request.choices, ...current.params, cache: true, includeMatrix: false,
        ...(request.composer && { composer: true }), ...(request.refresh && { refresh: true }), ...(request.restore && { restore: request.restore }) }
      const result = await agents.agentConfiguration(request.preview ? { ...params, preview: true } : params)
      if (!request.preview || !result.selectionPending || !active()) return result
      // A stale snapshot may predate the user's chosen model. Always check it
      // against live discovery before treating that preference as unavailable.
      if (!result.stale && missingModel(result)) return result
      if (!confirmedTarget) {
        requestedModel.value = model ?? result.models?.currentValue
        showModels(result)
      }
      try { return await agents.agentConfiguration(params) }
      catch (cause) {
        // The live provider may have removed the saved choice. Read its replacement
        // catalog once, without accepting a new default or hiding the rejection.
        if (result.stale && active() && hasAgentSelection(request.choices) && !isMachineUnreachableError(cause)) {
          const latest = await agents.agentConfiguration({ ...params, preview: true }).catch(() => undefined)
          if (latest && !latest.stale && active()) showModels(latest)
        }
        throw cause
      }
    }
    try {
      current.pending = read()
      const result = await current.pending
      if (active()) {
        if (missingModel(result)) {
          if (request.preview) showModels(result)
          throw new Error(`Unsupported agent model: ${model}`)
        }
        cache.remember(current.params, result, epoch, !request.restore && !hasAgentSelection(request.choices))
        confirm(result, current.params)
      }
    } catch (cause) {
      const next = takeNext(current)
      retire(current)
      if (request.id === requestId) error.value = cause instanceof Error ? cause.message : String(cause)
      // A failed setter may have partially changed the probe. The latest queued
      // model gets a fresh probe; an obsolete failure must not replace its UI.
      if (next && next.id === requestId) {
        const replacement = newProbe()
        replacement.next = next
        void readDraft(replacement)
      } else next?.resolve()
    } finally {
      current.pending = undefined
      request.resolve()
      if (refreshingRequest === request.id) refreshingRequest = null
      if (request.id === requestId) { loading.value = false; requestedModel.value = undefined }
      if (!current.retired && current.next) void readDraft(current)
      else {
        current.idle?.resolve()
        current.idle = undefined
      }
    }
  }

  async function configure(choices?: Choices, composer = false, refresh = false, silent = false): Promise<void> {
    const currentRequest = ++requestId
    const { workspaceId, sessionId, providerId } = target()
    if (!sessionId && !providerId) return
    // An explicit edit need not queue behind revalidation of the previous choice.
    if (!sessionId && refreshingRequest !== null) retire()
    error.value = null
    if (!sessionId && !refresh && !silent) {
      const confirmed = confirmedTarget && confirmedTarget.provider === providerId && confirmedTarget.workspaceId === workspaceId ? discovered.value ?? undefined : undefined
      const result = cache.read({ provider: providerId!, workspaceId }, confirmed, choices ?? selection.value ?? {}, composer)
      if (result) {
        // Cached choices do not mutate a retained ACP probe. A later cache miss
        // must restore the locally confirmed state into a fresh probe.
        retire()
        confirm(result, { provider: providerId!, workspaceId })
        loading.value = false
        requestedModel.value = undefined
        return
      }
    }
    refreshingRequest = silent ? currentRequest : null
    // Discovery can revalidate saved choices while create snapshots them.
    // Only an explicit edit or reload can require a different selection.
    changing.value = !!choices || refresh
    if (!silent) loading.value = true
    const changingModel = choices?.model !== undefined && choices.reasoningEffort === undefined && choices.mode === undefined
    requestedModel.value = !sessionId && changingModel && configuration.value?.models?.options.some(option => option.id === choices.model) ? choices.model : undefined
    if (!sessionId) {
      const current = probe ?? newProbe()
      current.next?.resolve()
      const confirmed = discovered.value
      // A daemon may have expired this probe. Restore only this target's
      // confirmed choices before an explicit edit; reload still reads defaults.
      const restore = choices && hasAgentSelection(choices) && confirmed && confirmed.provider.id === providerId
        && confirmedTarget?.provider === providerId && confirmedTarget.workspaceId === workspaceId ? agentConfigurationSelection(confirmed) : undefined
      const requested = { ...(choices ?? selection.value) }
      const preview = !choices && !composer && !refresh
      return new Promise(resolve => {
        current.next = { id: currentRequest, choices: requested, restore, refresh, composer, preview, resolve }
        void readDraft(current)
      })
    }
    try {
      if (choices) await agents.configureSession(sessionId, choices)
      else if (composer) await agents.sessionConfiguration(sessionId, true)
      else await agents.sessionConfiguration(sessionId)
    } catch (cause) {
      if (currentRequest === requestId) error.value = cause instanceof Error ? cause.message : String(cause)
    } finally {
      if (refreshingRequest === currentRequest) refreshingRequest = null
      if (!silent && currentRequest === requestId) loading.value = false
    }
  }

  function ensureLoaded(allowSilent = false): void {
    const { sessionId } = target()
    if (loading.value || refreshingRequest !== null) return
    if (sessionId) {
      const sessionError = agents.sessions[sessionId]?.error
      const silent = allowSilent && !sessionError && hasPopulatedControls(configuration.value)
      void configure(undefined, false, false, silent)
      return
    }
    if (!configuration.value) void configure()
    else if (!error.value && confirmedUntil <= Date.now()) void configure(undefined, false, false, true)
  }
  function toggle(): void {
    expanded.value = !expanded.value
    if (expanded.value) ensureLoaded(true)
  }
  function changeModel(model: string): Promise<void> {
    // The provider owns dependent effort/mode choices after a model change.
    return configure({ model })
  }
  function changeReasoningEffort(reasoningEffort: string): Promise<void> {
    return configure({ reasoningEffort })
  }
  function changeMode(mode: string): Promise<void> {
    return configure({ mode })
  }
  function changeConfigOption(configId: string, value: string | boolean): Promise<void> {
    return configure({ configValues: { [configId]: value } })
  }
  function reload(): Promise<void> {
    retire()
    const { providerId, workspaceId, sessionId } = target()
    if (!sessionId && providerId) cache.forget({ provider: providerId, workspaceId })
    return configure(sessionId ? undefined : {}, false, !sessionId)
  }
  /** Completion discovery shares this composer's existing draft provider session. */
  async function discover(): Promise<void> {
    const generation = contextGeneration
    // A queued edit can reuse the probe or replace it during silent revalidation.
    while (probe?.pending) {
      await (probe.idle ??= new Deferred()).promise
      if (generation !== contextGeneration) return
      if (error.value) throw new Error(error.value)
    }
    await configure(undefined, true)
    if (generation === contextGeneration && error.value) throw new Error(error.value)
  }
  function leaveContext(): void {
    ++contextGeneration
    ++requestId
    refreshingRequest = null
    retire()
  }
  function invalidate(): void {
    leaveContext()
    discovered.value = null
    confirmedTarget = undefined
    error.value = null
    loading.value = false
    requestedModel.value = undefined
    if (expanded.value || open?.()) ensureLoaded(expanded.value && !open?.())
  }
  watch(() => [target().workspaceId, target().sessionId, target().providerId, providers.revision], (current, previous) => {
    const targetChanged = current.slice(0, 3).some((value, index) => value !== previous[index])
    // The first registry snapshot can arrive after discovery begins. Only a
    // changed known revision indicates edited settings or a restarted daemon.
    const settingsChanged = previous[3] !== undefined && current[3] !== undefined && current[3] !== previous[3]
    if (targetChanged || settingsChanged && !target().sessionId) invalidate()
  })
  watch(() => [target().workspaceId, cache.workspaceDirectory(target().workspaceId)] as const, (current, previous) => {
    // A catalog refresh can move this Workspace without changing its ID. Fence
    // pending replies immediately; the first catalog does not replace a probe.
    if (current[0] === previous[0] && previous[1] !== undefined && current[1] !== previous[1] && !target().sessionId) invalidate()
  }, { flush: "sync" })
  watch(() => agents.sessionDefaults, (current, previous) => {
    if (!target().sessionId && current && current !== previous) invalidate()
  })
  onScopeDispose(leaveContext)

  const modelValue = computed(() => requestedModel.value ?? configuration.value?.models?.currentValue)
  const modelName = computed(() => configuration.value?.models?.options.find(option => option.id === modelValue.value)?.name ?? modelValue.value ?? selection.value?.model)
  const reasoningEffort = computed(() => configuration.value?.reasoningEfforts?.currentValue ?? selection.value?.reasoningEffort)
  const modeName = computed(() => configuration.value?.modes?.options.find(option => option.id === configuration.value?.modes?.currentValue)?.name ?? configuration.value?.modes?.currentValue ?? selection.value?.mode)
  return { configuration, expanded, loading, changing, error, modelName, modelValue, requestedModel, reasoningEffort, modeName, ensureLoaded, toggle, changeModel, changeReasoningEffort, changeMode, changeConfigOption, reload, discover }
}
