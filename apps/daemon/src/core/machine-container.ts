import { mkdir } from "node:fs/promises"
import { dirname, join } from "node:path"
import type { CentralTransport } from "@deskfleet/client/central-transport"
import { registrationOwner } from "@deskfleet/client/core/owner"
import { probeMcpHttpProtocol } from "@deskfleet/mcp/client"
import type { ActiveDesktopController, DesktopCapabilities } from "@deskfleet/protocol/control"
import { inferDefaultDeliveryPolicy } from "@deskfleet/protocol/super-agent-follow-up"
import { createContainer, createNoopLogger, defineKey, dispose, invoke, peek, provide, start, stop, type Container, type Logger, type ProvidedKey } from "injeca"
import type { AgentProvider } from "../acp/connection.ts"
import { AgentMcp } from "../agent/mcp.ts"
import { CentralAgentQuotas, type AgentQuotaAuthority } from "../agent/quotas.ts"
import { SessionDefaultsStore } from "../agent/session-defaults.ts"
import { AgentSessions } from "../agent/sessions.ts"
import { CentralClient } from "../central/client.ts"
import type { ControlPeers } from "../control/server.ts"
import type { PreviewPermissions } from "../desktop/preview.ts"
import { DaemonCatalog } from "../machine/catalog.ts"
import { readDefaultShell, readRemoteAgentSettings } from "../machine/host-settings.ts"
import { MachineOperations } from "../machine/operations.ts"
import { RegistrationCleanupError } from "../machine/registration-startup.ts"
import { dispatchMcp } from "../mcp/dispatch.ts"
import { RemoteMcp } from "../mcp/remote.ts"
import { restoreResourceLocks } from "../mcp/resource-locks.ts"
import { SessionResultDelivery } from "../mcp/results.ts"
import { McpServers } from "../mcp/servers.ts"
import { McpServerInspector } from "../mcp/status.ts"
import { AgentProviders } from "../providers/providers.ts"
import { ProviderSetup } from "../providers/setup.ts"
import { ProviderUpdates } from "../providers/updates.ts"
import { ScheduledTasks } from "../schedules/scheduled-tasks.ts"
import { SuperAttachmentStore } from "../super-agent/attachments.ts"
import { LocalFollowUpStore } from "../super-agent/follow-up-store.ts"
import { SuperFollowUpService } from "../super-agent/follow-up.ts"
import { createCoordinatorRuntime } from "../super-agent/provider.ts"
import type { routeSuperMessage } from "../super-agent/router.ts"
import { deterministicScheduleUuid } from "../super-agent/schedule.ts"
import { SuperAgentService, type SuperUserState } from "../super-agent/service.ts"
import { LocalSuperStore } from "../super-agent/store.ts"
import { createCoordinatorTriageModel } from "../super-agent/triage.ts"
import { superWorkspaces } from "../super-agent/workspaces.ts"
import { TerminalSessions, type TerminalFactory } from "../terminals/terminals.ts"
import { WorktreeCleanup } from "../worktrees/cleanup.ts"

export interface MachineOptions {
  peers: ControlPeers
  capabilities: (preview?: boolean) => Promise<DesktopCapabilities>
  desktopPermissions?: PreviewPermissions
  agentProvider?: AgentProvider
  superRoute?: typeof routeSuperMessage
  agentQuotas?: AgentQuotaAuthority
  auvPath?: string
  workspaceDirectory?: string
  terminalFactory?: TerminalFactory
  openCatalog?: Parameters<DaemonCatalog["init"]>[0]
  peerUpdates?: (current: ProviderUpdates) => Iterable<ProviderUpdates>
  centralTransport?: CentralTransport
  parentContainer?: Container
  onDesktopControllersChanged?: (controllers: ActiveDesktopController[]) => void
  logger?: Logger
  /** Called when a registration's active preview-free desktop viewer count changes. */
  desktopViewersChanged?: () => void
}

// Late-bound keys referenced inside callbacks before their units are provided.
const centralKey = defineKey<CentralClient>("machine:central", { exclusive: true })
const operationsKey = defineKey<MachineOperations>("machine:operations", { exclusive: true })
const frontDeskKey = defineKey<SuperAgentService>("machine:front-desk", { exclusive: true })
const followUpKey = defineKey<SuperFollowUpService>("machine:follow-up", { exclusive: true })
const schedulesKey = defineKey<ScheduledTasks>("machine:schedules", { exclusive: true })

function peekRunning<T>(container: Container, key: ProvidedKey<string, T, any>): T | undefined {
  const result = peek(container, key)
  return result.kind === "resolved" ? result.value : undefined
}

function requireRunning<T>(container: Container, key: ProvidedKey<string, T, any>, message: string): T {
  const value = peekRunning(container, key)
  if (value === undefined) throw new Error(message)
  return value
}

export function createMachineContainer(
  directory: string,
  hostDirectory: string,
  options: MachineOptions & { serverUrl?: string; teamId?: string },
) {
  const logger = options.logger ?? options.parentContainer?.logger ?? createNoopLogger()
  const owner = registrationOwner(options.serverUrl ?? "", options.teamId ?? "initial")
  const storageContainer = createContainer({ ...(options.parentContainer ? { parent: options.parentContainer } : {}), owner, logger })
  const runtimeContainer = createContainer({ parent: storageContainer, owner, logger })

  // Memoized stop hooks per instance let full-container stop unblock mutually waiting services
  // (e.g. agents.close() alongside central.stop()) without affecting single-unit replace().
  const stopRunners = new WeakMap<object, () => Promise<void>>()
  const registerStop = (instance: object, closeFn: () => void | Promise<void>) => {
    let pending: Promise<void> | undefined
    const run = () => pending ??= Promise.resolve().then(() => closeFn())
    stopRunners.set(instance, run)
    return run
  }
  const triggerStop = (instance: object | undefined) => {
    const promise = instance ? stopRunners.get(instance)?.() : undefined
    void promise?.catch(() => {})
    return promise
  }

  // Retain the latest instance per unit so getters still read closed handles after shutdown
  // while immediately reflecting hot-reloaded instances.
  const latest = new Map<string, unknown>()
  const remember = <T>(name: string, value: T): T => { latest.set(name, value); return value }
  const read = <T>(container: Container, key: ProvidedKey<string, T, any>): T => {
    const running = peekRunning(container, key)
    if (running !== undefined) return running
    if (latest.has(key.key)) return latest.get(key.key) as T
    throw new Error(`Machine unit '${key.key}' is not ready`)
  }

  // --- Stage 1: Durable storage (stays open across stop() and runtime hot-reloads) ---

  const dir = provide(storageContainer, "machine:directory", async () => {
    await mkdir(directory, { recursive: true, mode: 0o700 })
    return directory
  })

  const catalog = provide(storageContainer, "machine:catalog", {
    dependsOn: { dir },
    async build({ dependsOn, on }) {
      const value = remember("machine:catalog", new DaemonCatalog(dependsOn.dir, hostDirectory, options.workspaceDirectory))
      on("stop", () => value.close())
      await value.init(options.openCatalog)
      return value
    },
  })

  const providers = provide(storageContainer, "machine:providers", {
    dependsOn: { dir },
    async build({ dependsOn }) {
      const value = remember("machine:providers", new AgentProviders(dependsOn.dir, options.agentProvider, options.auvPath ? dirname(options.auvPath) : undefined))
      await value.init()
      return value
    },
  })

  const mcpServers = provide(storageContainer, "machine:mcp-servers", {
    dependsOn: { dir },
    async build({ dependsOn }) {
      const value = remember("machine:mcp-servers", new McpServers(dependsOn.dir, options.auvPath, probeMcpHttpProtocol))
      await value.init()
      return value
    },
  })

  const sessionDefaults = provide(storageContainer, "machine:session-defaults", {
    dependsOn: { dir },
    async build({ dependsOn }) {
      const value = new SessionDefaultsStore(dependsOn.dir)
      await value.init()
      return value
    },
  })

  const followUpStore = provide(storageContainer, "machine:follow-up-store", {
    dependsOn: { catalog },
    async build({ dependsOn, on }) {
      const value = new LocalFollowUpStore(dependsOn.catalog.native)
      on("stop", () => value.close())
      await value.init()
      return value
    },
  })

  const superStore = provide(storageContainer, "machine:super-store", {
    dependsOn: { catalog },
    async build({ dependsOn, on }) {
      const value = new LocalSuperStore<SuperUserState>(dependsOn.catalog.native)
      on("stop", () => value.close())
      await value.init()
      return value
    },
  })

  // Depends on catalog + stores so central.close() final sync completes before stores/catalog close.
  const centralFinalizer = provide(storageContainer, "machine:central-finalizer", {
    dependsOn: { catalog, followUpStore, superStore },
    build({ on }) {
      let current: CentralClient | undefined
      const closeCurrent = async () => { const target = current; current = undefined; await target?.close() }
      on("stop", closeCurrent)
      return { attach(central: CentralClient) { current = central }, closeCurrent }
    },
  })

  // --- Stage 2: Active runtime services (stopped by stop() / hot-reloadable) ---

  const authorize = (actor: Parameters<CentralClient["authorizeDelegation"]>[0]) =>
    requireRunning(runtimeContainer, centralKey, "Machine delegation is not ready").authorizeDelegation(actor)

  const terminals = provide(runtimeContainer, "machine:terminals", {
    dependsOn: { dir, catalog },
    async build({ dependsOn, on, effect }) {
      const value = remember("machine:terminals", new TerminalSessions({
        directory: join(dependsOn.dir, "terminals"),
        factory: options.terminalFactory,
        defaultShell: () => readDefaultShell(hostDirectory),
      }))
      effect(() => dependsOn.catalog.onSessionRelease(worktreeId => value.hangupOwned(worktreeId)))
      // Provider shutdown releases ACP handles through the still-live terminal registry.
      on("stop", () => value.close())
      await value.init()
      return value
    },
  })

  const setup = provide(runtimeContainer, "machine:setup", {
    dependsOn: { dir, terminals },
    build: ({ dependsOn }) => remember("machine:setup", new ProviderSetup(dependsOn.terminals, { directory: dependsOn.dir })),
  })

  const coordinator = provide(runtimeContainer, "machine:coordinator", {
    dependsOn: { providers },
    build({ dependsOn, on }) {
      const value = createCoordinatorRuntime(dependsOn.providers)
      on("stop", registerStop(value, () => value.close()))
      return value
    },
  })

  const quotas = provide(runtimeContainer, "machine:quotas", () =>
    options.agentQuotas ?? new CentralAgentQuotas((method, path, body) =>
      requireRunning(runtimeContainer, centralKey, "Team allowance is unavailable").quotaRequest(method, path, body),
    ),
  )

  const mcp = provide(runtimeContainer, "machine:mcp", {
    dependsOn: { mcpServers },
    async build({ dependsOn, on }) {
      const value = remember("machine:mcp", new AgentMcp({
        servers: signal => dependsOn.mcpServers.resolveAsync(signal),
        isSaWorkerSession: (sessionId, creationOperationId) =>
          peekRunning(runtimeContainer, frontDeskKey)?.isSaWorkerSession(sessionId, creationOperationId) === true,
        authorize: async actor => { await authorize(actor) },
        ports: (actor, scope) => requireRunning(runtimeContainer, centralKey, "Machine delegation is not ready").sessionPorts(actor, scope.sessionId),
        files: (actor, scope) => requireRunning(runtimeContainer, centralKey, "Machine delegation is not ready").sessionFiles(actor, scope.sessionId),
        dispatch: (method, params, actor, scope, context) => dispatchMcp(
          requireRunning(runtimeContainer, operationsKey, "Machine operations are not ready"),
          method, params, actor, scope,
          request => requireRunning(runtimeContainer, centralKey, "Machine delegation is not ready").remoteMcp(request),
          async () => (await readRemoteAgentSettings(hostDirectory)).allowLocalCrossWorkspace,
          {
            prepareCreate: async ({ actor: who, sessionId, workspaceId, schedule }) => {
              const delegation = peekRunning(runtimeContainer, frontDeskKey)?.workerDelegationForSession(sessionId)
              if (!delegation || delegation.userId !== who.userId) return {}
              if (delegation.hasNativeScheduleId) {
                const existing = peekRunning(runtimeContainer, schedulesKey)?.snapshot().find(t => t.id === delegation.hasNativeScheduleId)
                if (existing) return { duplicateOf: existing }
              }
              const operationId = deterministicScheduleUuid("mcp-schedule-create", delegation.userId, workspaceId, delegation.sourceMessageId, String(schedule.title ?? ""), String(schedule.prompt ?? ""))
              const scheduleId = deterministicScheduleUuid("mcp-schedule-id", delegation.userId, workspaceId, delegation.sourceMessageId, String(schedule.title ?? ""), String(schedule.prompt ?? ""))
              return { operationId, scheduleId, autoSubscribe: !!peekRunning(runtimeContainer, followUpKey), deliveryPolicy: inferDefaultDeliveryPolicy(String(schedule.title ?? ""), String(schedule.prompt ?? "")) }
            },
            onCreated: async ({ actor: who, workspaceId, task, deliveryPolicy }) => {
              const activeFollowUp = peekRunning(runtimeContainer, followUpKey)
              if (!who.userId || !activeFollowUp) return
              const active = activeFollowUp.isTakeoverActive(who.userId)
              await activeFollowUp.subscribeSchedule({
                userId: who.userId, workspaceId, scheduleId: task.id, scheduleTitle: task.title,
                targetKind: task.target.kind === "existing" ? "existing" : task.target.context,
                deliveryPolicy: deliveryPolicy ?? inferDefaultDeliveryPolicy(task.title, task.prompt),
                enabled: active, ...(active ? {} : { awaitingAuthorization: true }),
              })
            },
            reportFeedback: ({ actor: who, sessionId, report }) => {
              const activeFrontDesk = peekRunning(runtimeContainer, frontDeskKey)
              if (!activeFrontDesk) throw new Error("Super Agent reporting is unavailable on this machine")
              return activeFrontDesk.reportFromWorker(sessionId, report, who)
            },
          },
          context,
        ),
      }))
      on("stop", registerStop(value, () => value.close()))
      await value.init()
      return value
    },
  })

  const agents = provide(runtimeContainer, "machine:agents", {
    dependsOn: { catalog, providers, mcp, terminals, quotas, sessionDefaults, coordinator },
    async build({ dependsOn, on, effect }) {
      const value = remember("machine:agents", new AgentSessions(
        dependsOn.catalog, dependsOn.catalog.native, options.agentProvider,
        dependsOn.providers, dependsOn.mcp, dependsOn.terminals, dependsOn.quotas,
        {
          store: dependsOn.sessionDefaults,
          coordinatorOptions: dependsOn.coordinator.options,
          authorize: async actor => (actor.kind === "user" && peekRunning(runtimeContainer, centralKey) ? authorize(actor) : actor),
        },
      ))
      on("stop", registerStop(value, () => value.close()))
      await value.init()
      await restoreResourceLocks(value)
      effect(() => value.onSessionArchive(worktreeId => dependsOn.terminals.stopOwned(worktreeId)))
      void value.resumeArchiving().catch(error => console.error("Could not resume Session archiving", error))
      return value
    },
  })

  // followUpStore is initialized in Stage 1 so startup recovery immediately sees active SA subscribers.
  const schedules = provide(runtimeContainer, schedulesKey, {
    dependsOn: { dir, agents, catalog, providers, followUpStore },
    async build({ dependsOn, on }) {
      const isTakeoverActive = (uid: string) => {
        const auth = dependsOn.followUpStore.getAuth(uid)
        return !!auth && !auth.globalDisabled && auth.takeoverAllSessions === true && Object.values(auth.grants).some(grant => grant.enabled)
      }
      const value = remember(schedulesKey.key, new ScheduledTasks(dependsOn.dir, {
        agents: dependsOn.agents, catalog: dependsOn.catalog, providers: dependsOn.providers, authorize,
        allowHostedReports: async () => (await readRemoteAgentSettings(hostDirectory)).allowSuperAgent,
        isSubscribed: (scheduleId, ownerUserId) => {
          const activeFollowUp = peekRunning(runtimeContainer, followUpKey)
          if (activeFollowUp) return activeFollowUp.hasActiveScheduleSubscriber(scheduleId, ownerUserId)
          const sources = dependsOn.followUpStore.listSources().filter(src => src.sourceKind === "schedule" && src.sourceId === scheduleId)
          if (sources.some(src => src.state.enabled && !src.state.pausedReason && isTakeoverActive(src.userId))) return true
          return Boolean(ownerUserId && isTakeoverActive(ownerUserId) && !sources.some(src => src.userId === ownerUserId))
        },
        shouldEmitCreated: ownerUserId => peekRunning(runtimeContainer, followUpKey)?.hasAdoptAllSchedules(ownerUserId) ?? isTakeoverActive(ownerUserId),
      }))
      on("stop", registerStop(value, () => value.close()))
      await value.init()
      return value
    },
  })

  const providerUpdates = provide(runtimeContainer, "machine:provider-updates", {
    dependsOn: { dir, providers, agents },
    build({ dependsOn, on }) {
      const value: ProviderUpdates = remember("machine:provider-updates", new ProviderUpdates(dependsOn.providers, {
        probe: { directory: dependsOn.dir },
        stopProviders: providerIds => dependsOn.agents.stopProviders(providerIds),
        peers: () => options.peerUpdates?.(value) ?? [],
      }))
      on("stop", registerStop(value, () => value.close()))
      return value
    },
  })

  const mcpStatus = provide(runtimeContainer, "machine:mcp-status", {
    dependsOn: { dir, mcpServers },
    build({ dependsOn, on }) {
      const value = remember("machine:mcp-status", new McpServerInspector(dependsOn.mcpServers, dependsOn.dir))
      on("stop", () => value.close())
      return value
    },
  })

  const operations = provide(runtimeContainer, operationsKey, {
    dependsOn: { agents, catalog, providers, terminals, setup, providerUpdates, schedules, mcpServers, mcpStatus },
    build: ({ dependsOn }) => remember(operationsKey.key, new MachineOperations({ ...dependsOn, capabilities: options.capabilities })),
  })

  const remoteMcp = provide(runtimeContainer, "machine:remote-mcp", {
    dependsOn: { operations },
    build({ dependsOn, on }) {
      const value = new RemoteMcp(hostDirectory, dependsOn.operations)
      on("stop", registerStop(value, () => value.close()))
      return value
    },
  })

  const defaultCoordinator = process.platform === "darwin" ? "codex" : "claude-code"

  const followUp = provide(runtimeContainer, followUpKey, {
    dependsOn: { dir, followUpStore, superStore, agents, schedules, catalog, sessionDefaults, providers, coordinator },
    build({ dependsOn, on }) {
      const helpers = superWorkspaces(dependsOn.catalog, dependsOn.dir)
      const triageModel = createCoordinatorTriageModel({
        superStore: dependsOn.superStore, sessionDefaults: dependsOn.sessionDefaults,
        providers: () => dependsOn.providers.metadata().providers, defaultCoordinator,
        coordinatorModel: dependsOn.coordinator.model, coordinatorOptions: dependsOn.coordinator.options,
      })
      const value = remember(followUpKey.key, new SuperFollowUpService({
        followUpStore: dependsOn.followUpStore, superStore: dependsOn.superStore,
        agents: dependsOn.agents, schedules: dependsOn.schedules, authorize,
        workspaces: helpers.workspaces, historyCatalog: helpers.historyCatalog,
        onCatalogChanged: listener => dependsOn.catalog.onChange(() => listener()), triageModel,
        githubPullRequest: (actor, query) => requireRunning(runtimeContainer, centralKey, "Machine delegation is not ready").githubPullRequest(actor, query),
        isInteractiveBusy: (uid, wid) => peekRunning(runtimeContainer, frontDeskKey)?.isInteractiveBusy(uid, wid) ?? false,
        onRoomChanged: (uid, wid, sourceId) => peekRunning(runtimeContainer, frontDeskKey)?.notifySnapshotDirty(uid, wid, sourceId),
      }))
      on("stop", registerStop(value, () => value.close()))
      return value
    },
  })

  const frontDesk = provide(runtimeContainer, frontDeskKey, {
    dependsOn: { dir, catalog, superStore, sessionDefaults, followUp, schedules, operations, agents, providers, coordinator },
    build({ dependsOn, on }) {
      const helpers = superWorkspaces(dependsOn.catalog, dependsOn.dir)
      const value = remember(frontDeskKey.key, new SuperAgentService({
        coordinatorOptions: dependsOn.coordinator.options, coordinatorModel: dependsOn.coordinator.model,
        registration: () => peekRunning(runtimeContainer, centralKey)?.status(), defaultCoordinator,
        attachments: new SuperAttachmentStore(dependsOn.dir, (uid, path) => dependsOn.catalog.attachments.fileGrant(uid, path)),
        store: dependsOn.superStore, sessionDefaults: dependsOn.sessionDefaults,
        followUp: dependsOn.followUp, agents: dependsOn.agents, authorize, route: options.superRoute, ...helpers,
        providers: () => dependsOn.providers.metadata().providers,
        schedules: {
          handleSchedule: (method, params, actor) => dependsOn.operations.handle(method, params, actor),
          listSchedules: () => dependsOn.schedules.snapshot(),
          subscribeSchedule: params => dependsOn.followUp.subscribeSchedule(params).then(() => {}),
          setAdoptAllSchedules: (enabled, actor, opts) => dependsOn.followUp.setAdoptAllSchedules(enabled, actor, opts),
          isFollowUpAuthorized: uid => dependsOn.followUp.isTakeoverActive(uid),
          getScheduleSubscription: (uid, wid, sid) => dependsOn.followUp.getScheduleSubscription(uid, wid, sid),
          listScheduleRuns: async (uid, wid, sid, limit) => (await dependsOn.followUp.listRuns({ userId: uid, workspaceId: wid, sourceKind: "schedule", sourceId: sid, limit })).runs,
          getScheduleRun: (uid, wid, sid, runId) => dependsOn.followUp.getScheduleRun(uid, wid, sid, runId),
        },
      }))
      on("stop", registerStop(value, () => value.close()))
      return value
    },
  })

  const central = provide(runtimeContainer, centralKey, {
    dependsOn: { dir, operations, remoteMcp, frontDesk, centralFinalizer },
    build({ dependsOn, on }) {
      const value = remember(centralKey.key, new CentralClient(
        dependsOn.dir, dependsOn.operations, options.peers, undefined, dependsOn.remoteMcp,
        options.centralTransport, dependsOn.frontDesk.handle.bind(dependsOn.frontDesk), dependsOn.frontDesk.subscribeFeedback.bind(dependsOn.frontDesk),
        {
          onDesktopControllersChanged: options.onDesktopControllersChanged,
          onDesktopViewersChanged: () => options.desktopViewersChanged?.(),
          desktopPermissions: options.desktopPermissions,
        },
      ))
      dependsOn.centralFinalizer.attach(value)
      on("stop", registerStop(value, () => value.stop()))
      return value
    },
  })

  const resultsDelivery = provide(runtimeContainer, "machine:results-delivery", {
    dependsOn: { agents, central, followUp },
    build({ dependsOn, on, effect }) {
      const value = new SessionResultDelivery(dependsOn.agents.journal, request => dependsOn.central.remoteMcp(request))
      effect(() => dependsOn.central.onReady(() => {
        dependsOn.followUp.notifyAuthorizeRecovered()
        void value.recover().catch(error => console.warn("Session result recovery failed", error))
        void dependsOn.agents.resumeSystemBacklogs().catch(error => console.warn("Session auto-continue recovery failed", error))
      }))
      on("stop", registerStop(value, () => value.close()))
      return value
    },
  })

  const cleanup = provide(runtimeContainer, "machine:cleanup", {
    dependsOn: { agents, catalog, central },
    build({ dependsOn, on }) {
      const value = new WorktreeCleanup({
        agents: dependsOn.agents, catalog: dependsOn.catalog,
        pullRequest: (actor, query) => dependsOn.central.githubPullRequest(actor, query),
      })
      on("stop", registerStop(value, () => value.close()))
      return value
    },
  })

  // Subscribe central.onReady (via resultsDelivery) before opening the WebSocket in central.init().
  invoke(runtimeContainer, {
    dependsOn: { central, resultsDelivery, followUp, frontDesk, cleanup, schedules, providerUpdates, agents },
    async callback({ central: c, followUp: fu, frontDesk: fd, cleanup: wc, schedules: sc, providerUpdates: pu, agents: ag }, { on }) {
      on("dependency-change", ({ decide }) => decide.handled())
      await c.init()
      await fu.init()
      await fd.init()
      wc.start()
      sc.start()
      pu.start()
      ag.startConfigurationCache()
    },
  })

  let stopping: Promise<void> | undefined
  let closing: Promise<void> | undefined

  const stopRuntime = () => stopping ??= (async () => {
    // Providers must close concurrently with central.stop() so they unblock any awaited create/configure RPC.
    const resultsStopped = triggerStop(peekRunning(runtimeContainer, resultsDelivery))
    const followUpStopped = triggerStop(peekRunning(runtimeContainer, followUp))
    const frontDeskStopped = triggerStop(peekRunning(runtimeContainer, frontDesk))
    const coordinatorStopped = triggerStop(peekRunning(runtimeContainer, coordinator))
    await Promise.allSettled([triggerStop(peekRunning(runtimeContainer, cleanup))])
    await Promise.allSettled([triggerStop(peekRunning(runtimeContainer, remoteMcp))])
    await Promise.allSettled([
      resultsStopped, followUpStopped, frontDeskStopped, coordinatorStopped,
      triggerStop(peekRunning(runtimeContainer, providerUpdates)),
      triggerStop(peekRunning(runtimeContainer, schedules)),
      triggerStop(peekRunning(runtimeContainer, mcp)),
      triggerStop(peekRunning(runtimeContainer, central)),
      triggerStop(peekRunning(runtimeContainer, agents)),
    ])
    // Drain injeca reverse-topo teardown (runs effect disposers, propagates errors, closes terminals after agents).
    await stop(runtimeContainer)
  })()

  const closeAll = () => closing ??= (async () => {
    const failures: unknown[] = []
    try { await stopRuntime() } catch (error) { failures.push(error) }
    try { await dispose(storageContainer) } catch (error) { failures.push(error) }
    if (failures.length === 1) throw failures[0]
    if (failures.length > 1) throw new AggregateError(failures, "Failed to close machine resources")
  })()

  return {
    directory,
    storageContainer,
    runtimeContainer,
    units: { terminals, setup, coordinator, quotas, mcp, mcpStatus, agents, schedules, providerUpdates, operations, remoteMcp, followUp, frontDesk, central, resultsDelivery, cleanup },
    get catalog() { return read(storageContainer, catalog) },
    get providers() { return read(storageContainer, providers) },
    get mcpServers() { return read(storageContainer, mcpServers) },
    get setup() { return read(runtimeContainer, setup) },
    get providerUpdates() { return read(runtimeContainer, providerUpdates) },
    get agents() { return read(runtimeContainer, agents) },
    get terminals() { return read(runtimeContainer, terminals) },
    get central() { return read(runtimeContainer, central) },
    get schedules() { return read(runtimeContainer, schedules) },
    get followUp() { return read(runtimeContainer, followUp) },
    get frontDesk() { return read(runtimeContainer, frontDesk) },
    get mcp() { return read(runtimeContainer, mcp) },
    get operations() { return read(runtimeContainer, operations) },
    activeDesktopViewers(): number {
      try { return read(runtimeContainer, central).activeDesktopViewers() }
      catch { return 0 }
    },
    async start() {
      try {
        await start(storageContainer)
        await start(runtimeContainer)
      } catch (error) {
        try { await closeAll() }
        catch (cleanupError) { throw new RegistrationCleanupError([error, cleanupError], "Machine startup and cleanup failed", { cause: error }) }
        throw error
      }
    },
    async restartRuntime() {
      if (closing) throw new Error("Cannot restart a closed machine container")
      await stopRuntime()
      await peekRunning(storageContainer, centralFinalizer)?.closeCurrent()
      stopping = undefined
      await start(runtimeContainer)
    },
    stop: stopRuntime,
    close: closeAll,
  }
}

export type MachineContainer = ReturnType<typeof createMachineContainer>
