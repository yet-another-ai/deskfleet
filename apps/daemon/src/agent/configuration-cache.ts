import { randomUUID } from "node:crypto"
import { AgentConfigurationCatalogStore } from "./configuration-catalog-store.ts"
import { AgentConfigurationProbes } from "./configuration-probes.ts"
import { agentConfigurationIdentity, cachedAgentConfiguration } from "@deskfleet/protocol/agent-configuration-matrix"
import {
  agentConfigurationSelection, normalizeAgentConfigurationSelection,
  type AgentConfigOption, type AgentConfiguration, type AgentConfigurationMatrix, type AgentConfigurationParams,
  type AgentConfigurationSelection, type AgentConfigurationSnapshot,
} from "@deskfleet/protocol/agent-configuration"
import type { AgentConfig, AgentProvider } from "../acp/connection.ts"

interface Launch { provider: AgentProvider; config: AgentConfig }
interface Target { provider: string; workspaceId?: string }
interface ReadRequest { signal: AbortSignal; probes: Set<string> }
interface Entry {
  key: string
  params: Target
  loading?: Promise<void>
  /** Display-only fallback. Never participates in configuration or permission validation. */
  stale?: AgentConfigurationMatrix
  timer?: ReturnType<typeof setTimeout>
  failures: number
  lastHint?: string
  pendingHint?: string
  /** Exact foreground selections remain reusable even after the graph reaches its limit. */
  recent: Map<string, AgentConfigurationSnapshot>
  cwd: string
  launch: Launch
  controller: AbortController
  matrix: AgentConfigurationMatrix
  matrixGeneration: number
  identities: Map<string, number>
  initial?: Promise<AgentConfigurationSnapshot>
  initialComposer?: Promise<AgentConfigurationSnapshot>
  probeId: string
  probes: Set<string>
  queued: boolean
  exploring: boolean
  explored: boolean
}

function selectionSteps(selection: AgentConfigurationSelection, configuration: AgentConfigurationSnapshot): AgentConfigurationSelection[] {
  const normalized = normalizeAgentConfigurationSelection(selection, configuration.configOptions ?? [])
  return [
    ...(["model", "reasoningEffort", "mode"] as const).flatMap(key => normalized[key] === undefined ? [] : [{ [key]: normalized[key] }]),
    ...Object.entries(normalized.configValues ?? {}).map(([id, value]) => ({ configValues: { [id]: value } })),
  ]
}

function requestKey(params: AgentConfigurationParams): string {
  // Extra options are applied in insertion order and may depend on one another.
  const key = ({ model, reasoningEffort, mode, configValues }: AgentConfigurationSelection) =>
    [model, reasoningEffort, mode, Object.entries(configValues ?? {})]
  return JSON.stringify([key(params.restore ?? {}), key(params)])
}

const REFRESH_MS = 6 * 60 * 60_000
const RETRY_MS = 30_000

/** Registration-owned immutable catalogs; background ACP sessions never become user draft sessions. */
export class AgentConfigurationCache {
  readonly #store?: AgentConfigurationCatalogStore
  readonly #probes = new AgentConfigurationProbes()
  readonly #scope = randomUUID()
  readonly #entries = new Map<string, Entry>()
  readonly #queue: Entry[] = []
  readonly #tasks = new Set<Promise<unknown>>()
  readonly #maxStates: number
  readonly #maxTransitions: number
  readonly #timeoutMs: number
  readonly #requestTimeoutMs: number
  readonly #concurrency: number
  #active = 0
  #closed = false

  constructor(options: { directory?: string; maxStates?: number; maxTransitions?: number; timeoutMs?: number; requestTimeoutMs?: number; concurrency?: number } = {}) {
    if (options.directory) this.#store = new AgentConfigurationCatalogStore(options.directory)
    this.#maxStates = options.maxStates ?? 256
    this.#maxTransitions = options.maxTransitions ?? 4_096
    this.#timeoutMs = options.timeoutMs ?? 120_000
    this.#requestTimeoutMs = options.requestTimeoutMs ?? 45_000
    this.#concurrency = options.concurrency ?? 2
  }

  #key(params: Target, cwd: string, launch: Launch): string {
    return JSON.stringify([params.provider, params.workspaceId, cwd, launch.provider.id, launch.config.name, launch.config.binaryPath, launch.config.commandDirectory,
      Object.entries(launch.config.env ?? {}).sort(([left], [right]) => left.localeCompare(right))])
  }

  #entry(params: Target, cwd: string, launch: Launch): Entry {
    if (this.#closed) throw new Error("Agent configuration cache is stopping")
    const key = this.#key(params, cwd, launch)
    let entry = this.#entries.get(key)
    if (!entry || entry.launch.provider !== launch.provider) {
      if (entry) void this.#cancel(entry).catch(() => {})
      const probeId = randomUUID()
      entry = {
        key, failures: 0, recent: new Map(),
        params: { provider: params.provider, ...(params.workspaceId ? { workspaceId: params.workspaceId } : {}) }, cwd,
        launch: { provider: launch.provider, config: { ...launch.config, authentication: "existing" } },
        controller: new AbortController(), matrix: { configurations: [], transitions: [], complete: false }, matrixGeneration: 0,
        identities: new Map(), probeId, probes: new Set([probeId]), queued: false, exploring: false, explored: false,
      }
      this.#entries.set(key, entry)
      if (this.#store) entry.loading = this.#hydrate(entry)
    }
    return entry
  }

  async #hydrate(entry: Entry): Promise<void> {
    const matrix = await this.#store!.read(entry.key)
    const provider = matrix?.configurations[0]?.provider
    if (entry.controller.signal.aborted || !matrix || provider?.id !== entry.params.provider || provider.name !== entry.launch.config.name) return
    entry.stale = matrix
  }

  #save(entry: Entry): void {
    if (!this.#store || entry.controller.signal.aborted || !entry.matrix.configurations.length) return
    this.#track(this.#store.save(entry.key, entry.matrix))
  }

  #check(entry: Entry): void {
    entry.controller.signal.throwIfAborted()
    if (this.#closed) throw new Error("Agent configuration cache is stopping")
  }

  #track<T>(task: Promise<T>): Promise<T> {
    this.#tasks.add(task)
    void task.finally(() => this.#tasks.delete(task)).catch(() => {})
    return task
  }

  #remember(entry: Entry, configuration: AgentConfigurationSnapshot): number | undefined {
    this.#check(entry)
    const identity = agentConfigurationIdentity(configuration)
    const existing = entry.identities.get(identity)
    if (existing !== undefined) {
      const previous = entry.matrix.configurations[existing]!
      entry.matrix.configurations[existing] = structuredClone({ ...previous, ...configuration })
      return existing
    }
    if (entry.matrix.configurations.length >= this.#maxStates) {
      entry.matrix.complete = false
      return undefined
    }
    const index = entry.matrix.configurations.push(structuredClone(configuration)) - 1
    entry.identities.set(identity, index)
    entry.matrix.complete = false
    return index
  }

  #transition(entry: Entry, before: AgentConfigurationSnapshot, selection: AgentConfigurationSelection, after: AgentConfigurationSnapshot): void {
    const from = this.#remember(entry, before)
    const to = this.#remember(entry, after)
    if (from === undefined || to === undefined) return
    const encoded = JSON.stringify(selection)
    const existing = entry.matrix.transitions.find(transition => transition.from === from && JSON.stringify(transition.selection) === encoded)
    if (existing) {
      if (existing.to !== to) entry.matrix.complete = false
      existing.to = to
    }
    else if (entry.matrix.transitions.length < this.#maxTransitions) entry.matrix.transitions.push({ from, selection: structuredClone(selection), to })
    else entry.matrix.complete = false
  }

  #discardTransitions(entry: Entry): void {
    entry.matrixGeneration++
    entry.matrix = { configurations: [], transitions: [], complete: false }
    entry.identities.clear()
    entry.recent.clear()
    entry.initial = undefined
    entry.initialComposer = undefined
    entry.explored = false
  }

  #observeDefault(entry: Entry, configuration: AgentConfigurationSnapshot, generation: number): number | undefined {
    this.#check(entry)
    if (generation !== entry.matrixGeneration) return undefined
    const previous = entry.matrix.configurations[0]
    if (previous && agentConfigurationIdentity(previous) !== agentConfigurationIdentity(configuration)) {
      // A fresh ACP session has supplied new defaults, not another selection of
      // the old catalog. Old edges and in-flight traversal belong to that catalog.
      this.#discardTransitions(entry)
      entry.initial = Promise.resolve(structuredClone(configuration))
      entry.initialComposer = entry.initial
    }
    this.#remember(entry, configuration)
    if (generation !== entry.matrixGeneration) {
      this.#save(entry)
      this.#queueWarm(entry)
    }
    return entry.matrixGeneration
  }

  #result(entry: Entry, configuration: AgentConfigurationSnapshot, includeMatrix: boolean): AgentConfiguration {
    this.#check(entry)
    return structuredClone(includeMatrix ? { ...configuration, matrix: entry.matrix } : configuration)
  }

  #readProbe(entry: Entry, probeId: string, selection: AgentConfigurationSelection = {}, composer = false, launch = entry.launch): Promise<AgentConfiguration> {
    this.#check(entry)
    return this.#probes.read(this.#scope, { ...entry.params, probeId, ...selection, ...(composer ? { composer: true } : {}) }, entry.cwd, launch)
  }

  #initialize(entry: Entry, composer: boolean): Promise<AgentConfigurationSnapshot> {
    if (!entry.initial) {
      const generation = entry.matrixGeneration
      entry.initial = this.#readProbe(entry, entry.probeId).then(configuration => {
        this.#check(entry)
        if (generation !== entry.matrixGeneration) return configuration
        entry.stale = undefined
        this.#remember(entry, configuration)
        this.#save(entry)
        return configuration
      }).catch(async error => {
        await this.#probes.release(this.#scope, entry.probeId).catch(() => {})
        if (generation === entry.matrixGeneration) entry.initial = undefined
        throw error
      })
    }
    if (!composer) return entry.initial
    // Only command consumers wait for a command notification. A concurrent
    // model picker can read the initial catalog as soon as session/new returns.
    return entry.initialComposer ??= entry.initial.then(async configuration => {
      if (configuration.commands !== undefined || configuration.skills !== undefined) return configuration
      const generation = entry.matrixGeneration
      const enriched = await this.#readProbe(entry, entry.probeId, {}, true)
      this.#observeDefault(entry, enriched, generation)
      return enriched
    }).catch(error => {
      entry.initialComposer = undefined
      throw error
    })
  }

  /** A live Session may tell us a catalog changed, but never supplies another draft's defaults. */
  observeModels(params: Target, cwd: string, launch: Launch, models: AgentConfigOption): void {
    const entry = this.#entries.get(this.#key(params, cwd, launch))
    if (!entry || entry.launch.provider !== launch.provider || entry.queued) return
    const hint = JSON.stringify(models.options)
    if (entry.exploring) { entry.pendingHint = hint; return }
    this.#considerHint(entry, hint)
  }

  #considerHint(entry: Entry, hint: string): void {
    const current = entry.matrix.configurations[0]
    if (!current || entry.controller.signal.aborted) return
    // A particular Session may consistently advertise different choices.
    // Probe once per distinct signal, even on repeated config_option_update.
    if (hint !== entry.lastHint && hint !== JSON.stringify(current.models?.options ?? [])) this.#refresh(entry)
    entry.lastHint = hint
  }

  retainContexts(contexts: { workspaceId?: string; cwd: string }[]): void {
    const directories = new Map(contexts.map(context => [context.workspaceId, context.cwd]))
    for (const [key, entry] of this.#entries) {
      if (directories.get(entry.params.workspaceId) === entry.cwd) continue
      this.#entries.delete(key)
      this.#track(this.#cancel(entry).catch(() => {}))
    }
  }

  #refresh(entry: Entry): void {
    clearTimeout(entry.timer)
    if (entry.matrix.configurations.length) entry.stale = entry.matrix
    // Even identical defaults can conceal changed per-model capabilities.
    this.#discardTransitions(entry)
    this.#queueWarm(entry)
  }

  #schedule(entry: Entry, failed: boolean): void {
    if (this.#closed || entry.controller.signal.aborted) return
    clearTimeout(entry.timer)
    entry.failures = failed ? entry.failures + 1 : 0
    const delay = failed ? Math.min(RETRY_MS * 2 ** (entry.failures - 1), 30 * 60_000) : REFRESH_MS
    entry.timer = setTimeout(() => {
      entry.lastHint = undefined
      this.#refresh(entry)
    }, delay)
    entry.timer.unref()
  }

  warm(params: Target, cwd: string, launch: Launch): void {
    if (this.#closed) return
    this.#queueWarm(this.#entry(params, cwd, launch))
  }

  #queueWarm(entry: Entry): void {
    if (entry.queued || entry.exploring || entry.explored || entry.controller.signal.aborted || this.#closed) return
    entry.queued = true
    this.#queue.push(entry)
    this.#drain()
  }

  #drain(): void {
    while (!this.#closed && this.#active < this.#concurrency && this.#queue.length) {
      const entry = this.#queue.shift()!
      entry.queued = false
      if (entry.controller.signal.aborted) continue
      entry.exploring = true
      this.#active++
      this.#track(this.#explore(entry).catch(() => {}).finally(() => {
        entry.exploring = false
        this.#active--
        if (entry.pendingHint) {
          this.#considerHint(entry, entry.pendingHint)
          entry.pendingHint = undefined
        }
        this.#queueWarm(entry)
        this.#drain()
      }))
    }
  }

  async #explore(entry: Entry): Promise<void> {
    const generation = entry.matrixGeneration
    let expired = false
    const timer = setTimeout(() => {
      expired = true
      void this.#probes.release(this.#scope, entry.probeId).catch(() => {})
    }, this.#timeoutMs)
    timer.unref()
    let failed = true
    try {
      entry.explored = true
      if (entry.loading) await entry.loading
      this.#check(entry)
      const root = await this.#initialize(entry, false)
      if (generation !== entry.matrixGeneration) return
      // A composer may already be waiting on the same session's commands.
      // Finish that read before changing the session's selected model.
      if (entry.initialComposer) await entry.initialComposer
      if (generation !== entry.matrixGeneration || expired) return
      const alternatives = root.models?.options.filter(option => option.id !== root.models?.currentValue) ?? []
      failed = false
      for (const [index, model] of alternatives.entries()) {
        this.#check(entry)
        if (generation !== entry.matrixGeneration || expired) return
        if (index >= this.#maxTransitions || entry.matrix.configurations.length >= this.#maxStates) break
        // All warm transitions start at the provider default. Moving directly
        // from A to B can carry over A's mode, effort or provider-specific flags.
        const restored = await this.#readProbe(entry, entry.probeId, agentConfigurationSelection(root))
        if (generation !== entry.matrixGeneration || expired) return
        if (agentConfigurationIdentity(restored) !== agentConfigurationIdentity(root)) { failed = true; break }
        const selection = { model: model.id }
        const changed = await this.#readProbe(entry, entry.probeId, selection)
        if (generation !== entry.matrixGeneration || expired) return
        if (changed.models?.currentValue !== model.id) { failed = true; continue }
        this.#transition(entry, root, selection, changed)
      }
      // A model catalog doesn't imply that every possible effort/mode path is known.
      entry.matrix.complete = !root.configOptions?.length
    } catch {
      failed = true
    } finally {
      clearTimeout(timer)
      await this.#probes.release(this.#scope, entry.probeId).catch(() => {})
      if (generation === entry.matrixGeneration) {
        this.#save(entry)
        this.#schedule(entry, failed || expired)
      }
    }
  }

  read(params: AgentConfigurationParams, cwd: string, launch: Launch): Promise<AgentConfiguration> {
    const controller = new AbortController()
    const request: ReadRequest = { signal: controller.signal, probes: new Set() }
    let timer: ReturnType<typeof setTimeout>
    const deadline = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        const error = new Error("Agent configuration request timed out")
        controller.abort(error)
        // Shared startup/traversal has its own budget and may serve other readers.
        for (const probeId of request.probes) this.#track(this.#probes.release(this.#scope, probeId).catch(() => {}))
        reject(error)
      }, this.#requestTimeoutMs)
    })
    const reading = this.#track(this.#read(params, cwd, launch, request))
    return this.#track(Promise.race([reading, deadline]).finally(() => clearTimeout(timer)))
  }

  async #read(params: AgentConfigurationParams, cwd: string, launch: Launch, request: ReadRequest): Promise<AgentConfiguration> {
    const key = this.#key(params, cwd, launch)
    const old = params.refresh && this.#entries.get(key)
    if (old) this.#entries.delete(key)
    // Register the replacement before waiting for cleanup so an intervening
    // settings change or directory move cancels this read as well.
    const entry = this.#entry(params, cwd, launch)
    if (old) await this.#cancel(old)
    if (entry.loading) await entry.loading
    request.signal.throwIfAborted()
    this.#check(entry)
    const initialized = entry.matrix.configurations.length > 0
    const includeMatrix = params.includeMatrix !== false
    if (includeMatrix || entry.stale || params.refresh) this.#queueWarm(entry)
    if (params.preview && entry.stale) {
      const preview = cachedAgentConfiguration(entry.stale, undefined, params) ?? entry.stale.configurations[0]!
      return { ...this.#result(entry, preview, false), selectionPending: true, stale: true }
    }
    if (!initialized || params.refresh) {
      await this.#initialize(entry, params.composer === true)
      request.signal.throwIfAborted()
      this.#check(entry)
      if (includeMatrix && !entry.exploring) {
        entry.explored = false
        this.#queueWarm(entry)
      }
    }
    const source = cachedAgentConfiguration(entry.matrix, undefined, params.restore ?? {})
    const cached = (source && cachedAgentConfiguration(entry.matrix, source, params)) ?? entry.recent.get(requestKey(params))
    if (cached && (!params.composer || cached.commands !== undefined || cached.skills !== undefined || !initialized)) return this.#result(entry, cached, includeMatrix)
    if (params.preview) return { ...this.#result(entry, entry.matrix.configurations[0]!, false), selectionPending: true }
    // Discovery of an uncached transition has its own process, so a foreground
    // click never queues behind background traversal of other configurations.
    const probeId = randomUUID()
    entry.probes.add(probeId)
    request.probes.add(probeId)
    const privateLaunch: Launch = {
      config: entry.launch.config,
      provider: {
        id: entry.launch.provider.id,
        connect: (config, client) => {
          request.signal.throwIfAborted()
          const signal = client.signal ? AbortSignal.any([client.signal, request.signal]) : request.signal
          return entry.launch.provider.connect(config, { ...client, signal })
        },
      },
    }
    try {
      let generation: number | undefined = entry.matrixGeneration
      let current = await this.#readProbe(entry, probeId, {}, params.composer === true, privateLaunch)
      request.signal.throwIfAborted()
      generation = this.#observeDefault(entry, current, generation)
      for (const selection of [params.restore ?? {}, params]) {
        for (const step of selectionSteps(selection, current)) {
          request.signal.throwIfAborted()
          const next = await this.#readProbe(entry, probeId, step, false, privateLaunch)
          request.signal.throwIfAborted()
          if (step.model !== undefined && next.models?.currentValue !== step.model) throw new Error(`Unsupported agent model: ${step.model}`)
          if (generation === entry.matrixGeneration) this.#transition(entry, current, step, next)
          current = next
        }
      }
      this.#check(entry)
      // Keep this private selection, but do not pair an older process's catalog
      // with a matrix replaced by another reader while discovery was pending.
      if (generation !== entry.matrixGeneration) return structuredClone(current)
      if (entry.matrix.configurations.length >= this.#maxStates || entry.matrix.transitions.length >= this.#maxTransitions) {
        if (entry.recent.size >= 32) entry.recent.delete(entry.recent.keys().next().value!)
        entry.recent.set(requestKey(params), structuredClone(current))
      }
      this.#save(entry)
      return this.#result(entry, current, includeMatrix)
    } finally {
      await this.#probes.release(this.#scope, probeId).catch(() => {})
      entry.probes.delete(probeId)
      request.probes.delete(probeId)
    }
  }

  async #cancel(entry: Entry): Promise<void> {
    clearTimeout(entry.timer)
    entry.controller.abort(new Error("Agent configuration cache was invalidated"))
    await Promise.all([...entry.probes].map(probeId => this.#probes.release(this.#scope, probeId)))
  }

  async invalidate(): Promise<void> {
    for (const entry of this.#entries.values()) { clearTimeout(entry.timer); entry.controller.abort(new Error("Agent provider settings changed")) }
    this.#entries.clear()
    this.#queue.length = 0
    await Promise.all([this.#probes.invalidate(), this.#store?.clear()])
  }

  async close(): Promise<void> {
    this.#closed = true
    for (const entry of this.#entries.values()) { clearTimeout(entry.timer); entry.controller.abort(new Error("Agent configuration cache is stopping")) }
    this.#entries.clear()
    this.#queue.length = 0
    await this.#probes.close()
    await Promise.allSettled(this.#tasks)
    await this.#store?.close()
  }
}
