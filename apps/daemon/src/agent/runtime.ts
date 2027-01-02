import { randomUUID } from "node:crypto"
import type * as acp from "@agentclientprotocol/sdk/unstable"
import { commandPath } from "../acp/command-path.ts"
import { canContinueSession, supportsSteering, type AgentConfig, type AgentConnection, type AgentProvider } from "../acp/connection.ts"
import type { DaemonCatalog } from "../machine/catalog.ts"
import { AgentJournal, errorMessage, liveTurn, requireActiveSession, timestamp } from "./store.ts"
import { autoApprovePermission, type AgentCommand, type AgentInput, type AgentPermission, type AgentRun, type AgentSessionRecord, type AgentSnapshot, type AgentTurn } from "@deskfleet/protocol/agent"

import { applyAgentConfiguration, readAgentConfiguration } from "./configuration.ts"
import { agentComposerCatalog, agentConfiguration, agentPromptCapabilities, normalizeAgentConfigurationSelection, selectAgentOption, type AgentConfiguration, type AgentConfigurationSelection } from "@deskfleet/protocol/agent-configuration"
import { AgentComposerCommands } from "./composer-commands.ts"
import type { AgentDiscovery } from "./discovery.ts"
import { savedAgentConfiguration, selectReadOnlyMode } from "./session-configuration.ts"
import { withRestoredSessionMode } from "@deskfleet/agent-core"
import { AgentElicitations } from "./elicitations.ts"
import type { AgentMcp, AgentMcpLease } from "./mcp.ts"
import type { TerminalSessions } from "../terminals/terminals.ts"
import { CredentialBroker, type CredentialClients } from "../terminals/credential-broker.ts"
import { agentCredentialContext } from "../terminals/credential-context.ts"
import { consumeTurn, settleUndispatchedTurn, unavailableAgentQuotas, type AgentQuotaAuthority } from "./quotas.ts"
import { truncateGeneratedTitle } from "@deskfleet/protocol/titles"
import { subagentNotification } from "@deskfleet/protocol/agent-session-scope"
import { adhdCommand } from "@deskfleet/protocol/adhd-command"
import { workerReplyPrompt } from "./adhd-skill.ts"
import { prepareWorktreeBranchPrompt, providerPromptContent } from "../worktrees/branch-naming.ts"

export type ResolveAgentProvider = (providerId: string, signal?: AbortSignal) => Promise<{ provider: AgentProvider; config: AgentConfig }>
type RuntimeDiscovery = Pick<AgentDiscovery, "resolveProvider" | "modelObserver">
const systemCommand = async (journal: AgentJournal, sessionId: string, inputId: string): Promise<AgentCommand> => ({
  id: await journal.id(), operationId: randomUUID(), actor: { ...journal.actor(), kind: "system" },
  sessionId, method: "dispatch", params: { inputId }, isCanonical: true,
  status: "accepted", receivedAt: timestamp(),
})

/** Sums ACP token_usage updates for one turn. Agents must not repeat the same tokens across updates. */
function mergeTurnUsage(a?: acp.Usage, b?: acp.Usage | null): acp.Usage | undefined {
  if (!a) return b ?? undefined
  if (!b) return a
  const add = (x?: number | null, y?: number | null) => (x != null || y != null ? (x ?? 0) + (y ?? 0) : undefined)
  return {
    totalTokens: a.totalTokens + b.totalTokens,
    inputTokens: add(a.inputTokens, b.inputTokens),
    outputTokens: add(a.outputTokens, b.outputTokens),
    thoughtTokens: add(a.thoughtTokens, b.thoughtTokens),
    cachedReadTokens: add(a.cachedReadTokens, b.cachedReadTokens),
    cachedWriteTokens: add(a.cachedWriteTokens, b.cachedWriteTokens),
  }
}

/** One provider process, independent of all viewers of the durable Session. */
export class AgentRuntime {
  readonly journal: AgentJournal
  readonly sessionId: string
  readonly elicitations: AgentElicitations
  readonly #catalog: DaemonCatalog
  readonly #discovery: RuntimeDiscovery
  readonly #mcp?: AgentMcp
  readonly #terminals?: TerminalSessions
  readonly #quotas: AgentQuotaAuthority
  readonly #credentials?: CredentialBroker
  #providerSessionId?: string
  #mcpLease?: AgentMcpLease
  #providerName?: string
  #providerKind?: string
  #commands?: AgentComposerCommands
  #configuration?: acp.SessionConfigOption[]
  #availableConfiguration?: acp.SessionConfigOption[]
  #openingConfiguration = false
  #configurationEpoch = 0
  #configuring = false
  #forking = false
  #switching = false
  #switch?: Promise<void>
  #connection?: AgentConnection
  #run?: AgentRun
  #active?: { turn: AgentTurn; completion: Promise<void> }
  #endingTurn?: string
  #dispatching = false
  #pumpAgain = false
  #quotaPaused = false
  #stopping = false
  #interrupting = false
  #starting?: Promise<void>
  #startupAbort?: AbortController
  #stop?: Promise<void>
  #recovering?: Promise<void>
  #delivery?: Promise<void>
  readonly #permissions = new Map<string, (response: acp.RequestPermissionResponse) => void>()
  readonly #subagents = new Set<string>()
  readonly #discoveries = new Set<{ controller: AbortController; signal: AbortSignal; pending: Promise<AgentConfiguration> }>()

  constructor(journal: AgentJournal, catalog: DaemonCatalog, discovery: RuntimeDiscovery, sessionId: string, mcp?: AgentMcp, terminals?: TerminalSessions, quotas: AgentQuotaAuthority = unavailableAgentQuotas, clients?: CredentialClients, credentialDisconnectGraceMs?: number) {
    this.journal = journal
    this.#catalog = catalog
    this.#discovery = discovery
    this.#mcp = mcp
    this.#terminals = terminals
    this.#quotas = quotas
    this.sessionId = sessionId
    // The broker owns interactive credential prompts raised inside this
    // Session's terminals. It needs a client-attachment signal to decide
    // whether a prompt can reach anybody, so without one there is no broker
    // and terminals keep their previous behavior.
    this.#credentials = clients && terminals
      ? new CredentialBroker(journal, clients, credentialDisconnectGraceMs === undefined ? {} : { disconnectGraceMs: credentialDisconnectGraceMs })
      : undefined
    this.elicitations = new AgentElicitations(journal, sessionId, () => ({
      generation: this.#run?.generation, turnId: this.#active?.turn.id,
      running: this.running && (!this.#active || this.#endingTurn !== this.#active.turn.id),
      connected: this.running,
      ownsSession: id => this.#subagents.has(id),
    }), this.#credentials)
  }

  get running(): boolean { return !!this.#connection && !this.#stopping && this.#run?.state === "running" }

  /** Capture a quiet conversation while new inputs remain in the backlog. */
  async withFork<T>(action: (snapshot: AgentSnapshot) => Promise<T>): Promise<T> {
    if (this.#forking || this.#configuring || this.#switching || this.#active || this.#dispatching) throw new Error("Wait for the current Agent operation before forking")
    this.#forking = true
    try {
      await this.#starting
      const snapshot = await this.journal.read(this.sessionId)
      requireActiveSession(snapshot.session)
      if (snapshot.session.lifecycle !== "ready" || !snapshot.session.providerSessionId) throw new Error("This Session has no conversation to fork")
      if (!snapshot.session.capabilities?.fork) throw new Error("The agent does not support session fork")
      if (snapshot.turns.some(liveTurn) || snapshot.permissions.some(row => row.state === "pending") || snapshot.elicitations.some(row => row.state === "pending")) throw new Error("Wait for the current turn and questions before forking")
      return await action(snapshot)
    } finally {
      this.#forking = false
      void this.pump()
    }
  }

  async configuration(signal?: AbortSignal, composer = false): Promise<AgentConfiguration> {
    await this.#starting?.catch(() => {})
    signal?.throwIfAborted()
    const saved = await savedAgentConfiguration(this.journal, this.sessionId)
    const session = await this.journal.session(this.sessionId)
    const providerId = session.provider
    // Reading a removed provider's history remains possible. Only a new process
    // requires that its launch settings still exist.
    try {
      const launch = await this.#discovery.resolveProvider(providerId, signal)
      this.#providerName = launch.config.name
      this.#providerKind = launch.provider.id
    } catch {}
    const identity = { id: providerId, name: this.#providerName ?? providerId }
    const promptCapabilities = session.capabilities?.promptCapabilities
    if (composer && this.running) await this.#commands?.ready(signal)
    const availableCommands = this.#commands ? this.#commands.current : saved.commands
    const commands = availableCommands && agentComposerCatalog(availableCommands, this.#providerKind ?? "")
    if (session.archiveState !== "active" || this.running || !session.error) {
      return agentConfiguration(this.#configuration ?? saved.options, identity, promptCapabilities, commands)
    }
    // Discover alternatives without resuming the failed conversation, changing
    // its saved selection, or releasing any pending inputs.
    let available: AgentConfiguration
    if (this.#availableConfiguration?.length) available = agentConfiguration(this.#availableConfiguration, identity, promptCapabilities, commands)
    else {
      const previousStop = this.#stop
      await previousStop
      const worktree = await this.#catalog.sessionWorktree(this.sessionId)
      if (!worktree?.directories[0]) throw new Error("Session worktree is unavailable")
      const discovery = await this.journal.serial(this.sessionId, async () => {
        requireActiveSession(await this.journal.session(this.sessionId))
        if (this.#stop === previousStop) {
          this.#stop = undefined
          this.#stopping = false
        }
        const controller = new AbortController()
        const discoverySignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal
        const launch = await this.#discovery.resolveProvider(providerId, discoverySignal)
        const pending = readAgentConfiguration({ provider: providerId, ...saved.selection, composer }, worktree.directories[0]!.path,
          { ...launch, signal: discoverySignal, recoverSelection: true,
            onOptions: options => { this.#availableConfiguration = options },
          })
        const discovery = { controller, signal: discoverySignal, pending }
        this.#discoveries.add(discovery)
        return discovery
      })
      try { available = await discovery.pending }
      finally { this.#discoveries.delete(discovery) }
    }
    if (available.models && saved.selection.model !== undefined) available.models.currentValue = saved.selection.model
    if (available.reasoningEfforts && saved.selection.reasoningEffort !== undefined) available.reasoningEfforts.currentValue = saved.selection.reasoningEffort
    if (available.modes && saved.selection.mode !== undefined) available.modes.currentValue = saved.selection.mode
    for (const option of available.configOptions ?? []) {
      const value = saved.selection.configValues?.[option.id]
      if (typeof value === typeof option.currentValue) Object.assign(option, { currentValue: value })
    }
    return available
  }

  async configure(selection: AgentConfigurationSelection): Promise<AgentConfiguration> {
    requireActiveSession(await this.journal.session(this.sessionId))
    if (this.#forking || this.#configuring || this.#switching || this.#active || this.#dispatching) throw new Error("Wait for the current turn before changing the Agent configuration")
    // Pause backlog dispatch through startup and every provider configuration call.
    this.#configuring = true
    this.#configurationEpoch++
    try {
      // A concurrent ordinary retry may still be trying the old choices. Wait
      // for it, then let this explicit replacement control the next startup.
      await this.#starting?.catch(() => {})
      await this.start(selection)
      const snapshot = await this.journal.runtime(this.sessionId)
      requireActiveSession(snapshot.session)
      if (this.#active || snapshot.turns.some(liveTurn)) throw new Error("Wait for the current turn before changing the Agent configuration")
      const sessionId = snapshot.session.providerSessionId!
      await applyAgentConfiguration(this.#connection!, sessionId, this.#configuration ?? [], selection,
        options => this.#recordConfiguration(sessionId, options))
      return this.configuration()
    } finally {
      this.#configuring = false
      void this.pump()
    }
  }

  /** Replace the provider conversation with a new Agent, keeping history and the execution context. */
  switchAgent(providerId: string): Promise<void> {
    if (this.#switching) return Promise.reject(new Error("Another Agent switch is in progress"))
    if (this.#forking || this.#configuring || this.#active || this.#dispatching) {
      return Promise.reject(new Error("Wait for the current turn before switching Agents"))
    }
    this.#switching = true
    const action = this.#switchAgent(providerId).finally(() => {
      this.#switch = undefined
      this.#switching = false
    })
    this.#switch = action
    return action
  }

  async #switchAgent(providerId: string): Promise<void> {
    const session = await this.journal.session(this.sessionId)
    requireActiveSession(session)
    if (session.lifecycle !== "ready") throw new Error("This Session has no usable execution context")
    // Retrying an accepted switch after a lost response must not replace it again.
    if (session.provider === providerId) return
    // Reject an unavailable provider before stopping the current Agent.
    await this.#discovery.resolveProvider(providerId)
    await this.stop()
    await this.journal.serial(this.sessionId, async () => {
      const current = await this.journal.session(this.sessionId)
      requireActiveSession(current)
      if (current.lifecycle !== "ready") throw new Error("This Session has no usable execution context")
      if (current.provider === providerId) return
      const switched: AgentSessionRecord = {
        ...current, provider: providerId, providerSessionId: undefined, capabilities: undefined, error: undefined,
        // Older configuration and command catalogs belong to the replaced Agent.
        configurationSinceSeq: String(BigInt(current.lastEventSeq) + 1n), updatedAt: timestamp(),
      }
      await this.journal.commit(current, { session: switched, events: [this.journal.event(this.sessionId, "session", switched)] })
    })
    this.#configuration = undefined
    this.#availableConfiguration = undefined
    this.#commands = undefined
    this.#providerName = undefined
    this.#providerKind = undefined
  }

  async #recordConfiguration(sessionId: string, options: acp.SessionConfigOption[]): Promise<void> {
    const notification: acp.SessionNotification = { sessionId, update: { sessionUpdate: "config_option_update", configOptions: options } }
    await this.journal.serial(this.sessionId, async () => {
      const session = await this.journal.session(this.sessionId)
      this.#configuration = options
      this.#availableConfiguration = options
      await this.journal.commit(session, { events: [this.journal.event(this.sessionId, "acp", notification, { runGeneration: this.#run!.generation })] })
    })
  }

  async start(selection?: AgentConfigurationSelection, forkSource?: string): Promise<void> {
    requireActiveSession(await this.journal.session(this.sessionId))
    // A concurrent submission must not restart the Agent being replaced.
    if (this.#switch) {
      await this.#switch.catch(() => {})
      return this.start(selection, forkSource)
    }
    if (this.#stopping && this.#stop) {
      const stopping = this.#stop
      return stopping.then(() => {
        if (this.#stop === stopping) {
          this.#stop = undefined
          this.#stopping = false
        }
        return this.start(selection, forkSource)
      })
    }
    if (this.#recovering) return this.#recovering.then(() => this.start(selection, forkSource))
    if (this.running) { this.#quotaPaused = false; await this.pump(); return }
    if (this.#starting) return this.#starting
    this.#starting = this.#start(selection, forkSource).finally(() => {
      this.#starting = undefined
      this.#startupAbort = undefined
    })
    return this.#starting
  }

  async #start(selection?: AgentConfigurationSelection, forkSource?: string): Promise<void> {
    this.#quotaPaused = false
    this.#stopping = false
    this.#stop = undefined
    const startupAbort = new AbortController()
    this.#startupAbort = startupAbort
    this.#configurationEpoch++
    const snapshot = await this.journal.runtime(this.sessionId)
    requireActiveSession(snapshot.session)
    if (snapshot.session.lifecycle !== "ready" && !(forkSource && snapshot.session.lifecycle === "provisioning")) throw new Error("Session is not available for execution")
    await this.#active?.completion
    const savedConfiguration = await savedAgentConfiguration(this.journal, this.sessionId)
    if (selection) selection = normalizeAgentConfigurationSelection(selection, savedConfiguration.options)
    // Changing models accepts the new model's default effort while preserving
    // the Session's mode. The provider can reconcile that mode with the model.
    const requested = selection?.model !== undefined
      ? { ...selection, mode: selection.mode ?? savedConfiguration.selection.mode }
      : { ...savedConfiguration.selection, ...selection }
    requested.configValues = selection?.model !== undefined ? selection.configValues
      : { ...savedConfiguration.selection.configValues, ...selection?.configValues }
    const availableConfiguration = this.#availableConfiguration
    this.#availableConfiguration = undefined
    const worktree = await this.#catalog.sessionWorktree(this.sessionId)
    if (!worktree?.directories[0]) throw new Error("Session worktree is unavailable")
    const run: AgentRun = {
      sessionId: this.sessionId, generation: Math.max(0, ...snapshot.runs.map(run => run.generation)) + 1,
      state: "starting", startedAt: timestamp(),
    }
    await this.journal.serial(this.sessionId, async () => {
      const current = await this.journal.session(this.sessionId)
      requireActiveSession(current)
      await this.journal.commit(current, { runs: [run], events: [this.journal.event(this.sessionId, "run", run)] })
    })
    this.#run = run
    this.#subagents.clear()
    this.journal.live.auth(this.sessionId, run.generation, null)
    this.#commands?.close()
    this.#commands = new AgentComposerCommands()
    try {
      // Resolve at process launch so edits apply to the next run, while an
      // existing process keeps the settings with which it was started.
      const launch = await this.#discovery.resolveProvider(snapshot.session.provider)
      const observeModels = this.#discovery.modelObserver(snapshot.session, worktree.directories[0].path, launch)
      const { provider, config } = launch
      this.#providerName = config.name
      this.#providerKind = provider.id
      const connection = await provider.connect({ ...config, cwd: worktree.directories[0].path }, {
        capabilities: { configOptions: true, compaction: true, notices: true, plans: true, subagents: true },
        ...(this.#terminals ? { terminals: {
          sessions: this.#terminals, cwd: worktree.directories[0].path, worktreeId: worktree.id,
          ...(config.commandDirectory ? { commandDirectory: config.commandDirectory, path: commandPath(config.env ?? {}) } : {}),
          ...(this.#credentials ? { credentials: agentCredentialContext({
            broker: this.#credentials,
            historyDirectory: this.#terminals.directory,
            session: {
              sessionId: this.sessionId,
              providerSessionId: () => this.#providerSessionId,
              turnId: () => this.running && this.#active?.turn.runGeneration === run.generation && this.#active.turn.id !== this.#endingTurn
                ? this.#active.turn.id : undefined,
              machineId: () => this.journal.identity?.machineId,
            },
          }) } : {}),
        } } : {}),
        onUpdate: params => this.#update(params, run.generation, observeModels),
        onSubagentSession: id => {
          if (this.#run?.generation === run.generation && !this.#stopping) this.#subagents.add(id)
        },
        onAuthStatus: status => {
          if (this.#run?.generation === run.generation && !this.#stopping) this.journal.live.auth(this.sessionId, run.generation, status)
        },
        requestPermission: (params, signal) => this.#permission(params, signal, run.generation),
        requestElicitation: (params, signal) => this.elicitations.request(
          "sessionId" in params && typeof params.sessionId === "string" && this.#subagents.has(params.sessionId) ? subagentNotification(params) : params,
          signal, run.generation),
        completeElicitation: params => this.elicitations.complete(params, run.generation),
        onClose: error => this.#connectionLost(error, run.generation),
      })
      this.#connection = connection
      if (this.#stopping) throw new Error("Agent startup was stopped")
      const capabilities = connection.initialization.agentCapabilities
      const supportsAdditionalDirectories = !!capabilities?.sessionCapabilities?.additionalDirectories
      const additionalDirectories = worktree.directories.slice(1).map(directory => directory.path)
      if (this.#mcp) {
        const creation = (await this.journal.commands(this.sessionId)).find(command => command.isCanonical && (command.method === "_deskfleet/session/create" || command.method === "_deskfleet/session/fork"))
        if (!creation) throw new Error("This Session has no initiating command for MCP delegation")
        const lease = await this.#mcp.lease(
          this.sessionId,
          snapshot.session.workspaceId,
          creation.actor,
          !!snapshot.session.superAgent,
          creation.operationId,
          startupAbort.signal,
        )
        if (this.#stopping || startupAbort.signal.aborted) {
          lease.close()
          throw new Error("Agent startup was stopped")
        }
        this.#mcpLease = lease
        for (const server of this.#mcpLease.servers) {
          if ("type" in server && !capabilities?.mcpCapabilities?.[server.type]) {
            throw new Error(`This Agent does not support the ${server.type.toUpperCase()} transport required by MCP server "${server.name}". Change or disable that server in MCP Servers settings.`)
          }
        }
      }
      const hasDeskfleetMcp = this.#mcpLease?.servers.some(server => server.name === "deskfleet") === true
      const appendedInstructions: string[] = [
        "Format Markdown file links as valid CommonMark: paths without a scheme resolve relative to this Session's default working directory, and any destination containing spaces (including file:// URIs) must percent-encode spaces as %20 or wrap the destination in angle brackets (<file:///...>).",
      ]
      if (snapshot.session.superAgent) {
        appendedInstructions.push(
          "You are acting as the DeskFleet Super Agent coordinator for this Team. Help the user plan and orchestrate work across Workspaces on this machine and other consenting Team machines.",
          "Before dispatching work, inspect machine runtime status and scheduling hints (deskfleet_context / deskfleet_remote_machines / deskfleet_remote_machine), active sessions (deskfleet_sessions / deskfleet_remote_sessions), and Git/file state (git_branches, git_status, git_diff, remote_file_list/read). Prefer context='worktree' (with optional baseBranch) for Git Workspaces to avoid conflicting concurrent edits, declare mutually exclusive machine resources with resourceLocks (e.g. 'desktop', 'port:3000', 'heavy-build'), and avoid placing conflicting directory or locked tasks on the same machine.",
          "When a delegated worker pauses for a structured question, use deskfleet_session_answer on this machine or deskfleet_remote_session_answer on another. Use the assignment, Session and elicitation IDs from the notification and answer from user instructions or verified facts. Ask the user for a missing decision. Leave approvals, credentials and consent to the person handling the original request.",
          "For multi-assignment or independently reviewed work, create one deskfleet_team_objective with exact shared user constraints, targets, context (prefer 'worktree' for Git Workspaces), optional baseBranch/configuration/resourceLocks, and prerequisites. Execute returned Session commands with their original request IDs. Use deskfleet_session_ask and deskfleet_session_reply for worker questions, deskfleet_session_waits for outstanding requests, and session lifecycle tools (cancel/stop/archive/restore/fork/delete) to govern workers cleanly.",
          "On automated worker returns or reconnect, advance that objective (list if needed). Use retry to re-run or re-route a single blocked/failed branch (e.g. to another idle machine) without invalidating unrelated completed branches. Revise changed criteria (with affectedAssignments when scoped) and stop when requested. Read cited reports, clarify ambiguous candidates, and put selected reports in sourceReports for the receiving assignment. Await matching artifact verification and accept with the final conclusion. The conversation shows this stored conclusion automatically. Let that entry stand as the final response, including after a retry.",
        )
      }
      if (hasDeskfleetMcp) {
        if (!snapshot.session.superAgent) {
          appendedInstructions.push(
            "For an assignment from another Session, use deskfleet_session_ask without a target to ask your assigning coordinator. Give the specific missing fact and wait for the correlated reply. Keep worker conclusions distinct from human approvals.",
          )
        }
        appendedInstructions.push(
          "To hand off files or directories between machines, use deskfleet_remote_file_upload, deskfleet_remote_file_download, or deskfleet_remote_file_copy between two remote machines. Give the receiving Agent the returned destinationPath after a successful transfer. To access a remote loopback service from this machine, use deskfleet_remote_port_forward and stop it with deskfleet_remote_port_forward_stop when done.",
          "Use the DeskFleet MCP Session tools (deskfleet_session_create, deskfleet_session_send, deskfleet_sessions, deskfleet_session, and deskfleet_session_history, plus their remote equivalents) for task orchestration—such as coordinating independent tasks, cross-workspace or cross-machine workflows, or dispatching work to specific Agents and models—not for subagent scenarios; keep routine in-task subagent work in your native subagents instead of spawning separate DeskFleet Sessions. Inspect available Agents and model parameters with deskfleet_providers and deskfleet_provider_configuration (or deskfleet_remote_machine and deskfleet_remote_provider_configuration) before selecting provider or model configuration.",
          "When referencing a DeskFleet Session in Markdown replies, link it using `[Title](deskfleet://sessions/<sessionId>)` for a Session on this machine or `[Title](deskfleet://machines/<machineId>/sessions/<sessionId>)` for a Session on another machine.",
        )
      }
      const systemPrompt = appendedInstructions.length && capabilities?.sessionCapabilities?.systemPrompt
        ? {
          systemPrompt: {
            mode: "append" as const,
            content: [{
              type: "text" as const,
              text: appendedInstructions.join("\n\n"),
            }],
          },
        }
        : undefined
      const params = {
        cwd: worktree.directories[0].path,
        mcpServers: this.#mcpLease?.servers ?? [],
        ...(supportsAdditionalDirectories && additionalDirectories.length ? { additionalDirectories } : {}),
        ...systemPrompt,
      }
      let providerSessionId = snapshot.session.providerSessionId
      let responseOptions: acp.SessionConfigOption[] | undefined
      this.#openingConfiguration = true
      try {
        if (forkSource) {
          if (!capabilities?.sessionCapabilities?.fork || !connection.forkSession) throw new Error("The agent does not support session fork")
          const forked = await connection.forkSession({ ...params, sessionId: forkSource })
          if (!forked.sessionId || forked.sessionId === forkSource) throw new Error("The agent did not create an independent fork")
          providerSessionId = forked.sessionId
          responseOptions = forked.configOptions ?? undefined
        } else if (providerSessionId) {
          if (!canContinueSession(connection.initialization)) throw new Error("This agent cannot resume the saved conversation")
          responseOptions = (await connection.resume({ ...params, sessionId: providerSessionId })).configOptions ?? undefined
        } else {
          const created = await connection.newSession(params)
          providerSessionId = created.sessionId
          responseOptions = created.configOptions ?? undefined
        }
      } finally {
        this.#openingConfiguration = false
      }
      // Report only this process's catalog, even if applying a removed model fails below.
      if (!this.#stopping) observeModels?.(responseOptions ?? this.#availableConfiguration ?? [])
      // ACP may omit the catalog on resume, or return model options without modes.
      // Saved options still identify the setters, but their current values do not
      // describe this provider process.
      let configOptions = responseOptions === undefined
        ? this.#availableConfiguration ?? availableConfiguration ?? savedConfiguration.options
        : withRestoredSessionMode(responseOptions, savedConfiguration.options)
      this.#availableConfiguration = configOptions
      if (savedConfiguration.readOnly && requested.mode === undefined) {
        const readOnlyMode = selectReadOnlyMode(selectAgentOption(configOptions, "mode", "mode"))
        if (readOnlyMode) requested.mode = readOnlyMode
      }
      configOptions = await applyAgentConfiguration(connection, providerSessionId, configOptions, requested,
        options => { this.#availableConfiguration = options }, responseOptions === undefined)
      await this.#recordConfiguration(providerSessionId, configOptions)
      if (this.#stopping) throw new Error("Agent startup was stopped")
      run.state = "running"
      // Credential prompts are raised from a terminal, not from a provider RPC,
      // so the broker needs the live provider Session ID without a journal read.
      this.#providerSessionId = providerSessionId
      const promptCapabilities = agentPromptCapabilities(capabilities?.promptCapabilities)
      await this.journal.serial(this.sessionId, async () => {
        const current = await this.journal.session(this.sessionId)
        requireActiveSession(current)
        const session = {
          ...current, providerSessionId, lifecycle: "ready" as const, error: undefined, updatedAt: timestamp(),
          capabilities: {
            steering: supportsSteering(connection.initialization),
            resume: canContinueSession(connection.initialization),
            fork: !!capabilities?.sessionCapabilities?.fork && !!connection.forkSession,
            additionalDirectories: supportsAdditionalDirectories,
            ...(promptCapabilities ? { promptCapabilities } : {}),
          },
        }
        await this.journal.commit(current, { session, runs: [run], events: [
          this.journal.event(this.sessionId, "session", session), this.journal.event(this.sessionId, "run", run),
        ] })
      })
      // Finish the startup backlog check before a caller applies configuration.
      await this.pump()
    } catch (error) {
      this.#stopping = true
      this.journal.live.auth(this.sessionId, run.generation, null)
      this.#commands?.close()
      this.#releaseMcp()
      await this.#connection?.close().catch(() => {})
      this.#connection = undefined
      run.state = "failed"
      run.error = errorMessage(error)
      run.endedAt = timestamp()
      await this.journal.serial(this.sessionId, async () => {
        const current = await this.journal.session(this.sessionId)
        const session = { ...current, error: run.error, updatedAt: timestamp() }
        await this.journal.commit(current, { session, runs: [run], events: [this.journal.event(this.sessionId, "run", run), this.journal.event(this.sessionId, "session", session)] })
      })
      throw error
    }
  }

  async #update(params: acp.SessionNotification, generation: number, observeModels?: (options: acp.SessionConfigOption[]) => void): Promise<void> {
    if (this.#run?.generation !== generation || this.#stopping) return
    if (params.update.sessionUpdate === "subagent_update") this.#subagents.add(params.update.sessionId)
    if (params.update.sessionUpdate === "notice") {
      this.journal.live.notice(this.sessionId, generation, params.sessionId, params.update)
      return
    }
    const child = this.#subagents.has(params.sessionId)
    // Accumulate before any await so prompt completion can read the turn totals.
    if (params.update.sessionUpdate === "token_usage" && !child && this.#active) {
      this.#active.turn.usage = mergeTurnUsage(this.#active.turn.usage, params.update.usage)
    }
    if ((params.update.sessionUpdate === "agent_message_chunk" || params.update.sessionUpdate === "agent_thought_chunk")
      && params.update.content.type === "text") {
      const connection = this.#connection
      await this.journal.stream(this.journal.event(this.sessionId, "acp", child ? subagentNotification(params) : params, {
        runGeneration: generation, turnId: this.#active?.turn.id,
      }), error => {
        console.error("Could not persist Agent text", error)
        if (this.#connection === connection) void connection?.close().catch(() => {})
      })
      return
    }
    if (child) {
      await this.journal.appendAcp(this.sessionId, () => {
        if (this.#run?.generation !== generation || this.#stopping) return undefined
        return {
          events: [
            this.journal.event(this.sessionId, "acp", subagentNotification(params), { runGeneration: generation, turnId: this.#active?.turn.id }),
          ],
        }
      })
      return
    }
    const configurationEpoch = this.#configurationEpoch
    if (params.update.sessionUpdate === "available_commands_update"
      && (this.#run?.generation !== generation || this.#stopping)) return
    if (params.update.sessionUpdate === "config_option_update") {
      if (this.#run?.generation !== generation || this.#stopping) return
      if (this.#openingConfiguration) {
        this.#availableConfiguration = params.update.configOptions
        return
      }
      // Check on receipt: journal work can run after startup or a setter has
      // finished. Its confirmed response must win over an earlier notification.
      if (this.#run.state !== "running" || this.#configuring) return
    }
    if (params.update.sessionUpdate === "available_commands_update" || params.update.sessionUpdate === "config_option_update") {
      await this.journal.serial(this.sessionId, async () => {
        if (params.update.sessionUpdate === "available_commands_update") {
          if (this.#run?.generation !== generation || this.#stopping) return
          this.#commands?.update(params.update.availableCommands)
        }
        if (params.update.sessionUpdate === "config_option_update") {
          if (this.#run?.generation !== generation || this.#run.state !== "running" || this.#stopping
            || this.#configuring || configurationEpoch !== this.#configurationEpoch) return
          this.#configuration = params.update.configOptions
          this.#availableConfiguration = params.update.configOptions
          observeModels?.(params.update.configOptions)
        }
        const current = await this.journal.session(this.sessionId)
        const turnId = this.#active?.turn.id
        const events = [this.journal.event(this.sessionId, "acp", params, { runGeneration: generation, turnId })]
        await this.journal.commit(current, { events })
      })
      return
    }
    await this.journal.appendAcp(this.sessionId, current => {
      if (this.#run?.generation !== generation || this.#stopping) return undefined
      const turnId = this.#active?.turn.id
      const session = params.update.sessionUpdate === "session_info_update" && params.update.title && !current.titleCustomized
        ? { ...current, title: truncateGeneratedTitle(params.update.title), updatedAt: timestamp() } : undefined
      const events = [this.journal.event(this.sessionId, "acp", params, { runGeneration: generation, turnId })]
      if (session) events.push(this.journal.event(this.sessionId, "session", session))
      return { session, events }
    })
  }

  async #permission(request: acp.RequestPermissionRequest, signal: AbortSignal, generation: number): Promise<acp.RequestPermissionResponse> {
    const turnId = this.#active?.turn.id
    const current = () => !signal.aborted && !this.#stopping && this.#run?.generation === generation
      && (this.#run.state === "starting" || this.#run.state === "running")
      && (turnId === undefined || this.#active?.turn.id === turnId)
    const cancelled: acp.RequestPermissionResponse = { outcome: { outcome: "cancelled" } }
    if (!current()) return cancelled
    const permission: AgentPermission = {
      id: await this.journal.id(), sessionId: this.sessionId, runGeneration: generation,
      turnId, request: this.#subagents.has(request.sessionId) ? subagentNotification(request) : request,
      state: "pending", createdAt: timestamp(),
    }
    let resolve!: (response: acp.RequestPermissionResponse) => void
    const result = new Promise<acp.RequestPermissionResponse>(done => { resolve = done })
    this.#permissions.set(permission.id, resolve)
    try {
      await this.journal.serial(this.sessionId, async () => {
        const session = await this.journal.session(this.sessionId)
        if (!current()) { resolve(cancelled); return }
        const now = timestamp()

        let committed = permission
        if (session.archiveState !== "active") {
          committed = { ...permission, state: "cancelled", resolvedAt: now }
          resolve({ outcome: { outcome: "cancelled" } })
        } else if (session.yolo) {
          const approved = autoApprovePermission(permission, now, { actor: session.yoloActor })
          if (approved?.optionId) {
            committed = approved
            resolve({ outcome: { outcome: "selected", optionId: approved.optionId } })
          }
        }

        await this.journal.commit(session, {
          permissions: [committed],
          events: [this.journal.event(this.sessionId, "permission", committed)],
        })
      })
      const abort = () => { void this.cancelPermissions(permission.id).catch(error => console.error("Permission cancellation failed", error)) }
      signal.addEventListener("abort", abort, { once: true })
      if (signal.aborted || this.#stopping) abort()
      try {
        const response = await result
        return current() ? response : cancelled
      } finally { signal.removeEventListener("abort", abort) }
    } finally { this.#permissions.delete(permission.id) }
  }

  resolvePermission(id: string, optionId: string): void {
    this.#permissions.get(id)?.({ outcome: { outcome: "selected", optionId } })
    this.#permissions.delete(id)
  }

  async cancelPermissions(id?: string, turnId?: string): Promise<void> {
    await this.journal.serial(this.sessionId, async () => {
      const snapshot = await this.journal.pendingRequests(this.sessionId)
      const permissions = snapshot.permissions.filter(permission => (!id || permission.id === id) && (!turnId || permission.turnId === turnId))
        .map(permission => ({ ...permission, state: "cancelled" as const, resolvedAt: timestamp() }))
      if (permissions.length) await this.journal.commit(snapshot.session, { permissions, events: permissions.map(permission => this.journal.event(this.sessionId, "permission", permission)) })
      for (const permission of permissions) {
        this.#permissions.get(permission.id)?.({ outcome: { outcome: "cancelled" } })
        this.#permissions.delete(permission.id)
      }
    })
  }

  pump(): Promise<void> {
    if (!this.running || this.#active || this.#configuring || this.#forking || this.#quotaPaused) return Promise.resolve()
    if (this.#dispatching) {
      this.#pumpAgain = true
      return Promise.resolve()
    }
    this.#dispatching = true
    let launched = false
    const delivery = (async () => {
      try {
        const snapshot = await this.journal.runtime(this.sessionId)
        if (snapshot.session.archiveState !== "active" || snapshot.session.lifecycle !== "ready") return
        const input = snapshot.inputs.find(input => input.state === "pending")
        if (input) {
          await this.#launch(input.id, await systemCommand(this.journal, this.sessionId, input.id))
          launched = true
        }
      } catch (error) { console.error("Agent dispatch failed", error) }
    })().finally(() => {
      this.#dispatching = false
      this.#delivery = undefined
      const again = this.#pumpAgain
      this.#pumpAgain = false
      if (launched || again) void this.pump()
    })
    this.#delivery = delivery
    return delivery
  }

  /** A user submission or explicit resume retries a paused queue; plan updates alone do not. */
  resumeBacklog(): void { this.#quotaPaused = false; void this.pump() }

  /** Returns on delivery, not when the active prompt finishes. */
  steer(inputId: string, command: AgentCommand, requestedTurnId?: string): Promise<void> {
    if (!this.running || !this.#connection) return Promise.reject(new Error("Resume the Agent before steering"))
    if (this.#configuring || this.#forking) return Promise.reject(new Error("Wait for the current Agent operation before steering"))
    if (this.#dispatching) return Promise.reject(new Error("Another input is being delivered; retry after it is accepted"))
    this.#dispatching = true
    const delivery = this.#steer(inputId, command, requestedTurnId).finally(() => {
      this.#dispatching = false
      this.#delivery = undefined
      this.#pumpAgain = false
      void this.pump()
    })
    this.#delivery = delivery
    return delivery
  }

  async #steer(inputId: string, command: AgentCommand, requestedTurnId?: string): Promise<void> {
    const queuedCommand = await this.journal.serial(this.sessionId, async () => {
      const snapshot = await this.journal.runtime(this.sessionId, { inputId })
      const previous = this.#claim(snapshot, inputId, command, true)
      const firstText = previous.content.find(block => block.type === "text")?.text ?? ""
      if (!/^\s*\/\S+/u.test(firstText) && !adhdCommand(firstText)) return false
      const input: AgentInput = { ...previous, state: "pending", requestedDelivery: "backlog",
        requestedTurnId: undefined, dispatchCommandId: undefined, dispatcher: undefined, error: undefined }
      const rejected: AgentCommand = { ...command, status: "rejected", completedAt: timestamp(),
        error: "Commands must start a new turn; this input remains queued" }
      await this.journal.commit(snapshot, { inputs: [input], command: rejected, events: [
        this.journal.event(this.sessionId, "input", input), this.journal.event(this.sessionId, "command", rejected),
      ] })
      return true
    }, { priority: "high" })
    // Keep rejected command steering outside the delivery-error path: the
    // durable input is still valid and must remain in the shared backlog.
    if (queuedCommand) throw new Error("Commands must start a new turn; this input remains queued")
    let sent = false
    try {
      const active = this.#active
      if (active && requestedTurnId && active.turn.id !== requestedTurnId) throw new Error("The selected turn has already ended")
      if (!active) {
        await this.#launch(inputId, command, true)
        return
      }
      const connection = this.#connection!
      if (!supportsSteering(connection.initialization)) throw new Error("This agent does not support steering")
      const styledContent = await this.journal.serial(this.sessionId, async () => {
        const snapshot = await this.journal.runtime(this.sessionId, { inputId, turnId: active.turn.id })
        if (snapshot.turns.find(turn => turn.id === active.turn.id)?.state === "cancelling") return
        const input = this.#claim(snapshot, inputId, command, true)
        await this.journal.commit(snapshot, { inputs: [input], command, events: [this.journal.event(this.sessionId, "input", input)] })
        return workerReplyPrompt(input.content, (await this.journal.promptContext(this.sessionId)).adhd)
      }, { priority: "high" })
      if (!styledContent) {
        // A stop was committed before this steer could join. Use the normal inactive-turn fallback.
        await active.completion
        await this.#launch(inputId, command, true)
        return
      }
      const session = await this.journal.session(this.sessionId)
      requireActiveSession(session)
      if (!this.running) throw new Error("Agent stopped before delivery")
      const prompt = await this.#catalog.attachments.preparePrompt(
        this.sessionId,
        providerPromptContent(styledContent, session.provider),
        connection.initialization.agentCapabilities?.promptCapabilities ?? undefined,
      )
      sent = true
      const result = await connection.steer({ sessionId: session.providerSessionId!, prompt }, command.id)
      if (result.outcome === "inactive") {
        await active.completion
        if (!this.running) throw new Error("The Agent stopped before this input could start")
        await this.#launch(inputId, command, true)
      } else {
        await this.#delivered(inputId, command, active.turn.id, "steer")
      }
    } catch (error) {
      await this.#inputError(inputId, command, error, sent)
      throw error
    }
  }

  #claim(snapshot: AgentSnapshot, inputId: string, command: AgentCommand, alreadyClaimed = false): AgentInput {
    requireActiveSession(snapshot.session)
    const input = snapshot.inputs.find(input => input.id === inputId)
    if (!input || (input.state !== "pending" && !(alreadyClaimed && input.state === "dispatching" && input.dispatchCommandId === command.id))) {
      throw new Error("This input has already been handled")
    }
    return { ...input, state: "dispatching", dispatchCommandId: command.id, dispatcher: command.actor, error: undefined }
  }

  async #launch(inputId: string, command: AgentCommand, alreadyClaimed = false): Promise<void> {
    if (!this.running || !this.#connection || !this.#run || this.#active) throw new Error("Agent is not ready for a new turn")
    const connection = this.#connection
    const turnId = await this.journal.id()
    const models = agentConfiguration(this.#configuration ?? []).models
    const turn: AgentTurn = {
      id: turnId, sessionId: this.sessionId, initialInputId: inputId, dispatchCommandId: command.id,
      runGeneration: this.#run.generation, state: "running", consumed: false, startedAt: timestamp(),
      ...(models?.currentValue ? { model: {
        id: models.currentValue,
        name: models.options.find(option => option.id === models.currentValue)?.name ?? models.currentValue,
      } } : {}),
    }
    const { styledContent, hasTask, original } = await this.journal.serial(this.sessionId, async () => {
      const snapshot = await this.journal.runtime(this.sessionId, { inputId })
      if (!this.running || snapshot.session.lifecycle !== "ready") throw new Error("Agent is stopping")
      if (snapshot.turns.some(liveTurn)) throw new Error("The current turn has not finished")
      const input = { ...this.#claim(snapshot, inputId, command, alreadyClaimed), turnId: turn.id, actualDelivery: "turn_start" as const }
      const context = await this.journal.promptContext(this.sessionId)
      await this.journal.commit(snapshot, { inputs: [input], turns: [turn], command, events: [
        this.journal.event(this.sessionId, "input", input), this.journal.event(this.sessionId, "turn", turn),
      ] })
      return { styledContent: workerReplyPrompt(input.content, context.adhd), hasTask: context.hasTask, original: input.content }
    })
    const session = await this.journal.session(this.sessionId)
    if (session.archiveState !== "active" || !this.running || this.#connection !== connection) {
      await this.#finish(turn, inputId, command, undefined, new Error("Agent stopped before delivery"), false)
      return
    }
    let done!: () => void
    const completion = new Promise<void>(resolve => { done = resolve })
    this.#active = { turn, completion }
    let sent = false
    void (async () => {
      let prompt = await this.#catalog.attachments.preparePrompt(
        this.sessionId,
        styledContent,
        connection.initialization.agentCapabilities?.promptCapabilities ?? undefined,
      )
      if (session.context === "worktree" && !hasTask) {
        const worktree = await this.#catalog.sessionWorktree(this.sessionId)
        const preferences = await this.#catalog.sessionWorktreePreferences(this.sessionId)
        prompt = await prepareWorktreeBranchPrompt(session, original, worktree?.directories ?? [],
          preferences.branchNaming, this.journal.identity.originId, prompt)
      }
      if (!this.running || this.#connection !== connection) throw new Error("Agent stopped before delivery")
      prompt = providerPromptContent(prompt, session.provider)
      await consumeTurn(this.journal, this.#quotas, turn)
      sent = true
      return await connection.prompt({ sessionId: session.providerSessionId!, prompt })
    })().then(
      result => this.#finish(turn, inputId, command, result),
      async error => {
        const outcome = sent ? undefined : await settleUndispatchedTurn(this.journal, turn, command, error)
        if (outcome === "paused") this.#quotaPaused = true
        if (!outcome) await this.#finish(turn, inputId, command, undefined, error, sent)
      },
    ).catch(error => console.error("Could not persist Agent turn completion", error)).finally(() => {
      if (this.#active?.turn.id === turn.id) this.#active = undefined
      done()
      void this.pump()
    })
  }

  async #delivered(inputId: string, command: AgentCommand, turnId: string, delivery: "steer" | "turn_start"): Promise<void> {
    await this.journal.serial(this.sessionId, async () => {
      const snapshot = await this.journal.runtime(this.sessionId, { inputId })
      const previous = snapshot.inputs.find(input => input.id === inputId)
      if (!previous || previous.dispatchCommandId !== command.id) return
      const input: AgentInput = { ...previous, state: "delivered", turnId, actualDelivery: delivery, deliveredAt: timestamp() }
      const completed = { ...command, status: "completed" as const, completedAt: timestamp(), result: {
        operationId: command.operationId, commandId: command.id, sessionId: this.sessionId, inputId, turnId, delivery,
      } }
      await this.journal.commit(snapshot, { inputs: [input], command: completed, events: [this.journal.event(this.sessionId, "input", input)] })
    })
  }

  async #inputError(inputId: string, command: AgentCommand, error: unknown, uncertain = true): Promise<void> {
    await this.journal.serial(this.sessionId, async () => {
      const snapshot = await this.journal.runtime(this.sessionId, { inputId })
      const previous = snapshot.inputs.find(input => input.id === inputId)
      if (!previous || previous.dispatchCommandId !== command.id) return
      const state = uncertain ? "uncertain" : "failed"
      const input: AgentInput = { ...previous, state, error: errorMessage(error) }
      await this.journal.commit(snapshot, { inputs: [input], command: { ...command, status: state, error: input.error, completedAt: timestamp() }, events: [this.journal.event(this.sessionId, "input", input)] })
    })
  }

  async #finish(turn: AgentTurn, inputId: string, command: AgentCommand, result?: acp.PromptResponse, error?: unknown, uncertain = true): Promise<void> {
    this.#endingTurn = turn.id
    await this.cancelPermissions(undefined, turn.id)
    await this.elicitations.cancel(undefined, turn.id)
    if (result) await this.#delivered(inputId, command, turn.id, "turn_start")
    else await this.#inputError(inputId, command, error, uncertain)
    await this.journal.serial(this.sessionId, async () => {
      const snapshot = await this.journal.runtime(this.sessionId, { turnId: turn.id })
      const current = snapshot.turns.find(value => value.id === turn.id)
      if (!current || !liveTurn(current)) return
      const interrupted = Boolean(error) || (this.#interrupting && result?.stopReason === "cancelled")
      const finished: AgentTurn = {
        ...current, state: interrupted ? "interrupted" : result?.stopReason === "cancelled" ? "cancelled" : "completed",
        endedAt: timestamp(), stopReason: interrupted ? undefined : result?.stopReason, error: error ? errorMessage(error) : undefined,
        usage: turn.usage,
      }
      await this.journal.commit(snapshot, { turns: [finished], events: [this.journal.event(this.sessionId, "turn", finished)] })
    })
  }

  async cancel(turnId: string): Promise<void> {
    if (this.#active?.turn.id !== turnId || !this.#connection) return
    const connection = this.#connection
    const session = await this.journal.session(this.sessionId)
    if (this.#active?.turn.id !== turnId) return
    this.#endingTurn = turnId
    await this.cancelPermissions(undefined, turnId)
    await this.elicitations.cancel(undefined, turnId)
    if (this.#active?.turn.id === turnId && this.#connection === connection) await connection.cancel(session.providerSessionId!)
  }

  #connectionLost(error: Error, generation: number): void {
    if (this.#run?.generation !== generation || this.#stopping) return
    this.#stopping = true
    this.#startupAbort?.abort(error)
    this.journal.live.auth(this.sessionId, generation, null)
    this.#releaseMcp()
    this.#commands?.close()
    this.#connection = undefined
    const recovery = this.#lost(error, generation).catch(error => console.error("Agent recovery failed", error)).finally(() => {
      if (this.#recovering === recovery) this.#recovering = undefined
    })
    this.#recovering = recovery
  }

  async #lost(error: Error, generation: number): Promise<void> {
    await this.cancelPermissions()
    await this.elicitations.cancel()
    await this.journal.serial(this.sessionId, async () => {
      const snapshot = await this.journal.runtime(this.sessionId, { generation })
      const previous = snapshot.runs.find(run => run.generation === generation)
      if (!previous || !["starting", "running"].includes(previous.state)) return
      const run: AgentRun = { ...previous, state: "interrupted", endedAt: timestamp(), error: errorMessage(error) }
      if (this.#run?.generation === generation) this.#run = run
      await this.journal.commit(snapshot, { runs: [run], events: [this.journal.event(this.sessionId, "run", run)] })
    })
  }

  stop(reason: "stopped" | "interrupted" = "stopped"): Promise<void> {
    if (reason === "interrupted") this.#interrupting = true
    if (this.#stop) return this.#stop
    const stopping = this.#stopRun().finally(() => { this.#interrupting = false })
    this.#stop = stopping
    void stopping.catch(() => { if (this.#stop === stopping) this.#stop = undefined })
    return stopping
  }
  async #stopRun(): Promise<void> {
    const interruptRun = this.#interrupting && Boolean(this.#active || this.#starting || this.#run?.state === "starting")
    this.#stopping = true
    this.#startupAbort?.abort(new Error("Agent startup was stopped"))
    if (this.#run) this.journal.live.auth(this.sessionId, this.#run.generation, null)
    this.#commands?.close()
    this.#releaseMcp()
    const discoveries = [...this.#discoveries]
    for (const discovery of discoveries) discovery.controller.abort(new Error("Agent configuration discovery was stopped"))
    // Startup can be awaiting session/new or resume. Closing its connection
    // must be able to reject that RPC before we wait for startup to finish.
    if (this.#starting) await this.#connection?.close()
    await this.#starting?.catch(() => {})
    this.#releaseMcp()
    await Promise.all(discoveries.map(async discovery => {
      try { await discovery.pending }
      catch (error) { if (error !== discovery.signal.reason) throw error }
    }))
    await this.#recovering
    // Reset the broker before cancelling questions: its pending prompts must
    // fail their helpers rather than outlive the run that spawned them. The
    // listener survives, so resuming this Session needs no new broker.
    this.#credentials?.reset()
    this.#providerSessionId = undefined
    await this.cancelPermissions()
    await this.elicitations.cancel()
    const connection = this.#connection
    if (!this.#interrupting && this.#active) await this.cancel(this.#active.turn.id)
    await connection?.close()
    await this.#delivery?.catch(() => {})
    await this.#active?.completion
    this.#connection = undefined
    await this.journal.serial(this.sessionId, async () => {
      const session = await this.journal.session(this.sessionId)
      if (!this.#run) return
      this.#run = { ...this.#run, state: interruptRun ? "interrupted" : "stopped", endedAt: timestamp() }
      await this.journal.commit(session, { runs: [this.#run], events: [this.journal.event(this.sessionId, "run", this.#run)] })
    })
  }

  /** Releases resources this runtime owns beyond one run. */
  async dispose(): Promise<void> {
    await this.#credentials?.close().catch(error => console.error("Could not close the credential broker", error))
  }

  #releaseMcp(): void {
    this.#mcpLease?.close()
    this.#mcpLease = undefined
  }
}
