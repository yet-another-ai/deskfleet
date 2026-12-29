import { sessionLifecycleTools } from "@deskfleet/mcp/session-lifecycle"
import { createHash } from "node:crypto"
import { stopSessionAssignment } from "./assignment-stop.ts"
import { waitingAssignment } from "./results.ts"
import { checkoutRevision, commitId, reviewBaseRevisions } from "./review-checkout.ts"
import { assignmentStopped, delegationOperationId, dispatchAssignment, type DelegationSource } from "./delegation.ts"
import { z } from "zod"
import type { AgentActor, AgentElicitation, AgentReceipt, AgentSnapshot, SessionOrigin } from "@deskfleet/protocol/agent"
import { canonicalJson } from "../agent/params.ts"
import { validateAgentConfigurationSelection, type AgentConfiguration, type AgentConfigurationSelection } from "@deskfleet/protocol/agent-configuration"
import { validateCatalogParams } from "@deskfleet/protocol/catalog"
import { validateProviderId } from "@deskfleet/protocol/provider"
import type { MachineOperations } from "../machine/operations.ts"
import type { McpCallContext } from "../agent/mcp.ts"
import { dispatchRemoteFiles, dispatchRemoteFileTransfer } from "./files.ts"
import {
  cancelMcpSessionTurn, forkMcpSession, runMcpSessionLifecycle,
  validateSessionCancel, validateSessionFork, validateSessionLifecycleTarget,
} from "./lifecycle.ts"
import {
  validateFileList, validateFileReadText, validateProviderTarget,
  isRemoteSchedule, remoteSchedules, validateWorkspaceDelete, validateWorkspaceUpdate,
} from "./inspection.ts"
import { collectMachineRuntimeStatus, enrichSessionRecords } from "./telemetry.ts"
import {
  beginResourceLockClaim, persistSessionResourceLocks, resourceLocksSchema, sessionResourceLocks,
} from "./resource-locks.ts"
import { withDispatchReservation } from "./conflict-guard.ts"
import type { ScheduledTask } from "@deskfleet/protocol/schedule"
import type { RemoteMcpOperation, RemoteMcpRequest } from "@deskfleet/protocol/generated/central-control"

export interface McpScope { sessionId: string; workspaceId?: string; superAgent?: boolean }
export interface McpScheduleBridge {
  prepareCreate?(context: { actor: AgentActor; sessionId: string; workspaceId: string; schedule: Record<string, unknown> }): Promise<{
    duplicateOf?: ScheduledTask
    operationId?: string
    scheduleId?: string
    autoSubscribe?: boolean
    deliveryPolicy?: "every_run" | "exceptions_only"
  } | undefined>
  onCreated?(context: { actor: AgentActor; workspaceId: string; task: ScheduledTask; deliveryPolicy?: "every_run" | "exceptions_only" }): Promise<void>
  reportFeedback?(context: { actor: AgentActor; sessionId: string; report: Record<string, unknown> }): Promise<unknown>
}

const nonEmpty = z.string().refine(v => v.trim().length > 0)
const configValuesSchema = z.record(nonEmpty, z.union([nonEmpty, z.boolean()]))
const configurationSchema = z.strictObject({
  model: nonEmpty.optional(),
  reasoningEffort: nonEmpty.optional(),
  mode: nonEmpty.optional(),
  configValues: configValuesSchema.optional(),
})
const providerConfigurationSchema = z.strictObject({
  provider: nonEmpty,
  workspaceId: nonEmpty.optional(),
  configuration: configurationSchema.optional(),
})
const requestIdSchema = z.uuid().transform(id => id.toLowerCase())
const sessionAnswerSchema = z.strictObject({
  sessionId: nonEmpty, elicitationId: nonEmpty, assignmentRequestId: requestIdSchema,
  content: z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.array(z.string())])),
})
const sessionCreateSchema = z.strictObject({
  requestId: requestIdSchema, supersedesRequestId: requestIdSchema.optional(),
  workspaceId: nonEmpty.optional(), provider: nonEmpty, context: z.enum(["worktree", "directory"]).default("directory"),
  title: nonEmpty.optional(), prompt: nonEmpty.optional(), baseBranch: nonEmpty.optional(),
  reviewRevision: z.string().regex(commitId).optional(),
  allowConcurrentDirectory: z.boolean().optional(),
  resourceLocks: resourceLocksSchema.optional(),
  forceResourceLock: z.boolean().optional(),
  yolo: z.boolean().optional(),
  configuration: configurationSchema.optional(),
})
const gitBranchesSchema = z.strictObject({ workspaceId: nonEmpty })
const gitStatusSchema = z.strictObject({
  sessionId: nonEmpty,
  mode: z.enum(["uncommitted", "base"]).optional(),
  force: z.boolean().optional(),
})
const gitDiffSchema = z.strictObject({
  sessionId: nonEmpty,
  repositoryId: nonEmpty,
  path: nonEmpty,
  kind: z.enum(["branch", "staged", "unstaged", "untracked"]),
  mode: z.enum(["uncommitted", "base"]).optional(),
  ignoreWhitespace: z.boolean().optional(),
  includeContext: z.boolean().optional(),
})
const sessionSendSchema = z.strictObject({
  requestId: requestIdSchema, supersedesRequestId: requestIdSchema.optional(),
  sessionId: nonEmpty, prompt: nonEmpty, delivery: z.enum(["backlog", "steer"]).default("backlog"), turnId: nonEmpty.optional(),
  provider: nonEmpty.optional(),
  configuration: configurationSchema.optional(),
  allowConcurrentDirectory: z.boolean().optional(),
  resourceLocks: resourceLocksSchema.optional(),
  forceResourceLock: z.boolean().optional(),
})
const workspaceCreateSchema = z.strictObject({
  name: nonEmpty,
  directories: z.array(z.strictObject({ path: nonEmpty })).min(1),
})

function hasConfigurationSelection(configuration: AgentConfigurationSelection | undefined): boolean {
  if (!configuration) return false
  return configuration.model !== undefined
    || configuration.reasoningEffort !== undefined
    || configuration.mode !== undefined
    || (configuration.configValues !== undefined && Object.keys(configuration.configValues).length > 0)
}

function validateConfiguration(configuration: AgentConfigurationSelection | undefined): void {
  if (configuration !== undefined) validateAgentConfigurationSelection(configuration as Record<string, unknown>)
}

function validateProviderConfiguration(params: Record<string, unknown>) {
  const parsed = providerConfigurationSchema.parse(params)
  validateProviderId(parsed.provider)
  validateConfiguration(parsed.configuration)
  return parsed
}

function validateSessionCreate(params: Record<string, unknown>) {
  const parsed = sessionCreateSchema.parse(params)
  validateProviderId(parsed.provider)
  validateConfiguration(parsed.configuration)
  if (!parsed.workspaceId && parsed.context !== "directory") throw new Error("Sessions without a workspace use the home directory")
  if (parsed.baseBranch !== undefined && parsed.context !== "worktree") throw new Error("Invalid base branch")
  if (parsed.reviewRevision && (parsed.context !== "worktree" || parsed.baseBranch)) throw new Error("A review revision needs an isolated worktree and no base branch")
  return parsed
}

function validateSessionSend(params: Record<string, unknown>) {
  const parsed = sessionSendSchema.parse(params)
  if (parsed.provider !== undefined) validateProviderId(parsed.provider)
  validateConfiguration(parsed.configuration)
  if (parsed.turnId !== undefined && parsed.delivery !== "steer") throw new Error("turnId requires steer delivery")
  if (parsed.delivery === "steer" && (parsed.provider !== undefined || hasConfigurationSelection(parsed.configuration))) {
    throw new Error("Changing Agent or configuration requires backlog delivery")
  }
  return parsed
}

function validateWorkspaceCreate(params: Record<string, unknown>) {
  const parsed = workspaceCreateSchema.parse(params)
  validateCatalogParams("workspaceCreate", parsed)
  return parsed
}

export function validateGitBranches(params: Record<string, unknown>) {
  return gitBranchesSchema.parse(params)
}

export function validateGitStatus(params: Record<string, unknown>) {
  return gitStatusSchema.parse(params)
}

export function validateGitDiff(params: Record<string, unknown>) {
  const parsed = gitDiffSchema.parse(params)
  if (parsed.kind === "branch" && parsed.mode !== "base") throw new Error("Branch diff requires mode='base'")
  return parsed
}

function formatMcpProviderConfiguration(configuration: AgentConfiguration | null) {
  if (!configuration) return null
  const primary = new Set([configuration.models?.id, configuration.reasoningEfforts?.id, configuration.modes?.id])
  const extraOptions = (configuration.configOptions ?? []).filter(option => !primary.has(option.id))
  return {
    provider: configuration.provider,
    models: configuration.models,
    reasoningEfforts: configuration.reasoningEfforts,
    modes: configuration.modes,
    ...(extraOptions.length ? { configOptions: extraOptions } : {}),
    ...(configuration.promptCapabilities ? { promptCapabilities: configuration.promptCapabilities } : {}),
  }
}

export async function queryMcpProviderConfiguration(agents: MachineOperations["agents"], params: Record<string, unknown>, actor: AgentActor): Promise<unknown> {
  const { provider, workspaceId, configuration } = validateProviderConfiguration(params)
  const result = await agents.handle("_deskfleet/agent/configuration", {
    provider,
    ...(workspaceId !== undefined ? { workspaceId } : {}),
    ...configuration,
    cache: true,
    includeMatrix: false,
  }, actor) as AgentConfiguration | null
  return formatMcpProviderConfiguration(result)
}

export async function createMcpWorkspace(catalog: MachineOperations["catalog"], params: Record<string, unknown>): Promise<unknown> {
  const validated = validateWorkspaceCreate(params)
  return catalog.handle({ method: "workspaceCreate", params: validated })
}

function resolveChildYolo(requested: boolean | undefined, parentYolo: boolean | undefined): boolean | undefined {
  if (parentYolo) return requested === false ? undefined : true
  if (requested === true) throw new Error("Only a YOLO Session can create a YOLO child Session")
  return undefined
}

function mcpSender(actor: AgentActor, sourceSuperAgent: boolean | undefined): AgentActor {
  return { ...actor, via: sourceSuperAgent ? "super_agent_mcp" : "mcp" }
}

export async function answerMcpSession(agents: MachineOperations["agents"], params: Record<string, unknown>, actor: AgentActor, source: DelegationSource) {
  if (source.kind !== "superAgent" || actor.kind !== "user" || !actor.userId || !actor.deviceId) throw new Error("A Team coordinator is required")
  const { sessionId, elicitationId, assignmentRequestId, content } = sessionAnswerSchema.parse(params)
  // A corrected answer can follow a validation error. Replaying the same answer returns its original receipt.
  const operationId = delegationOperationId(source, actor, assignmentRequestId, canonicalJson(["answer", sessionId, elicitationId, content]))
  const result = await agents.handle("_deskfleet/elicitation/respond", {
    sessionId, elicitationId, operationId, assignmentRequestId, delegationSource: source, response: { action: "accept", content },
  }, mcpSender(actor, true)) as AgentElicitation
  if (result.state !== "resolved") throw new Error("The question is no longer pending")
  return { sessionId, elicitationId, turnId: result.turnId, state: result.state }
}

async function releaseSupersededAssignment(
  agents: MachineOperations["agents"], source: DelegationSource, actor: AgentActor, previous: string | undefined,
) {
  if (!previous) return
  // Cancel the replaced turn's open form so a backlog replacement can start. A
  // shared turn may remain unconfirmed; the replacement still proceeds.
  await stopSessionAssignment(agents, source, !source.teamId, actor, { requestId: previous }).catch(() => {})
}

export async function createMcpSession(agents: MachineOperations["agents"], params: Record<string, unknown>, actor: AgentActor,
  source: DelegationSource, catalog?: MachineOperations["catalog"]): Promise<unknown> {
  const options = validateSessionCreate(params)
  const { requestId, supersedesRequestId, workspaceId, provider, context, title, prompt, baseBranch, reviewRevision, yolo, configuration } = options
  if (await assignmentStopped(agents.journal, source, actor, requestId)) throw new Error("This assignment has been stopped")
  let baseRevisions: Awaited<ReturnType<typeof reviewBaseRevisions>> | undefined
  if (reviewRevision) {
    const workspace = (await catalog?.native.snapshot())?.workspaces.find(w => w.id === workspaceId)
    const main = workspace?.worktrees.find(tree => !tree.sessionId)
    if (!main) throw new Error("Review Workspace is unavailable")
    baseRevisions = await reviewBaseRevisions(main.directories, reviewRevision)
  }
  await releaseSupersededAssignment(agents, source, actor, supersedesRequestId)
  const sender = mcpSender(actor, source.kind === "superAgent")
  const step = (name: string) => delegationOperationId(source, actor, requestId, name)
  const origin: SessionOrigin = { kind: "delegated", sessionId: source.sessionId }
  if (source.machineId) origin.machineId = source.machineId
  if (source.kind === "superAgent") origin.ownerAgent = true
  // Always pass an explicit boolean so MCP child creation obeys resolveChildYolo
  // and never silently inherits interactive new-session auto-approval defaults.
  const createId = step("create")
  async function create() {
    const snapshot = await agents.handle("_deskfleet/session/create", {
      ...(workspaceId ? { workspaceId } : {}), operationId: createId, ...(title ? { title } : {}),
      provider, context, ...(baseBranch ? { baseBranch } : {}), ...(baseRevisions && { baseRevisions }), yolo: yolo === true, origin, ...configuration,
    }, sender) as AgentSnapshot
    if (snapshot.session?.lifecycle && snapshot.session.lifecycle !== "ready") throw new Error(snapshot.session.error ?? "Session provisioning failed")
    if (snapshot.session?.error) throw new Error(snapshot.session.error)
    return snapshot
  }
  if (prompt === undefined) return create()
  const submitId = step("submit")
  const target = { createId, directoryWorkspace: context === "directory" ? workspaceId : undefined }
  const { sessionId, receipt } = await withDispatchReservation(agents, submitId, target, options, async replay => {
    const snapshot = await create()
    if (reviewRevision && !replay && (!catalog || await checkoutRevision(catalog, snapshot) !== reviewRevision)) {
      throw new Error("The review worktree is not clean at the requested commit")
    }
    const sessionId = snapshot.session.id
    const receipt = await submitDelegatedInput(agents, sessionId, prompt, "backlog", undefined, sender, source, requestId, submitId,
      replay ? undefined : options.resourceLocks)
    return { sessionId, receipt }
  })
  const current = await agents.handle("_deskfleet/session/subscribe", { sessionId }, actor) as AgentSnapshot
  return { ...current, delegationReceipt: receipt }
}

export async function sendMcpSession(agents: MachineOperations["agents"], params: Record<string, unknown>, actor: AgentActor, source: DelegationSource): Promise<unknown> {
  const options = validateSessionSend(params)
  const { requestId, supersedesRequestId, sessionId, prompt, delivery, turnId, provider, configuration } = options
  if (await assignmentStopped(agents.journal, source, actor, requestId)) throw new Error("This assignment has been stopped")
  await releaseSupersededAssignment(agents, source, actor, supersedesRequestId)
  const sender = mcpSender(actor, source.kind === "superAgent")
  const step = (name: string) => delegationOperationId(source, actor, requestId, name)
  const submitId = step("submit")
  return withDispatchReservation(agents, submitId, { sessionId }, options, async replay => {
    if (provider !== undefined) {
      const switched = await agents.handle("_deskfleet/session/switch-agent", { sessionId, operationId: step("switch"), provider }, sender) as AgentSnapshot | undefined
      if (switched?.session?.error) throw new Error(switched.session.error)
    }
    if (hasConfigurationSelection(configuration)) {
      await agents.handle("_deskfleet/session/configure", { sessionId, operationId: step("configure"), ...configuration }, sender)
    }
    return submitDelegatedInput(agents, sessionId, prompt, delivery, turnId, sender, source, requestId, submitId,
      replay ? undefined : options.resourceLocks)
  })
}

async function submitDelegatedInput(
  agents: MachineOperations["agents"], sessionId: string, prompt: string, delivery: "backlog" | "steer",
  turnId: string | undefined, sender: AgentActor, source: DelegationSource, requestId: string, operationId: string,
  locks: string[] | undefined,
): Promise<AgentReceipt> {
  // Pending in-memory claim first so concurrent conflict scans see the locks,
  // then durable Session metadata before submit so a crash after the receipt
  // cannot leave a busy Session without restored ownership.
  const claim = beginResourceLockClaim(agents, sessionId, locks)
  if (locks?.length) {
    try {
      await persistSessionResourceLocks(agents.journal, sessionId, sessionResourceLocks(agents, sessionId))
    } catch (error) {
      claim.rollback()
      throw error
    }
  }
  try {
    const receipt = await agents.handle("_deskfleet/input/submit", {
      sessionId, operationId, delivery, ...(turnId ? { turnId } : {}),
      content: [{ type: "text", text: prompt, _meta: {
        "deskfleet/delegation": { source, requestId, submitOperationId: operationId },
      } }],
    }, sender) as AgentReceipt
    claim.commit()
    return receipt
  } catch (error) {
    claim.rollback()
    if (locks?.length) {
      await persistSessionResourceLocks(agents.journal, sessionId, sessionResourceLocks(agents, sessionId)).catch(() => {})
    }
    throw error
  }
}

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Expected tool arguments")
  return value as Record<string, unknown>
}

/** Workspace Sessions share their Workspace unless cross-workspace delegation is enabled; machine-scoped and Super Agent Sessions can delegate into any Workspace without seeing other machine-scoped Sessions. */
function sameDelegation(session: { id: string; workspaceId?: string }, scope: McpScope, crossWorkspace: boolean): boolean {
  if (!crossWorkspace) return session.workspaceId === scope.workspaceId
  return session.id === scope.sessionId || session.workspaceId !== undefined
}

/** Local resources stay within the Session's delegation; remote tools use a separately authorized route. */
export async function dispatchMcp(
  operations: MachineOperations, method: string, value: unknown, actor: AgentActor, scope: McpScope,
  remote?: (request: RemoteMcpRequest) => Promise<unknown>,
  allowLocalCrossWorkspace?: () => Promise<boolean> | boolean,
  scheduleBridge?: McpScheduleBridge,
  context?: McpCallContext,
): Promise<unknown> {
  const params = object(value)
  const source = await operations.agents.requireActive(scope.sessionId)
  if (source.session.workspaceId !== scope.workspaceId || Boolean(source.session.superAgent) !== Boolean(scope.superAgent)) {
    throw new Error("MCP delegation scope no longer exists")
  }
  const machineOrSuperScope = scope.workspaceId === undefined || scope.superAgent === true
  const crossWorkspace = machineOrSuperScope || Boolean(await allowLocalCrossWorkspace?.())
  if (method === "mcp/sessionAnswer") {
    return answerMcpSession(operations.agents, params, actor, { sessionId: scope.sessionId, ...(scope.superAgent && { kind: "superAgent" }) })
  }
  if (method === "remoteMcp/teamObjective") {
    if (!scope.superAgent || !remote || actor.kind !== "user" || !actor.userId || !actor.deviceId) throw new Error("A Team coordinator is required")
    const { trustedUserRequestHash: _untrusted, ...args } = params
    if (args.action === "create" || args.action === "revise") {
      const turn = source.turns.findLast(t => t.state === "running" || t.state === "starting")
      const text = args.userRequest
      const matching = turn && typeof text === "string" && source.inputs.some(i =>
        (i.turnId === turn.id || i.id === turn.initialInputId) && i.author.kind === "user" && !i.author.via &&
        i.author.userId === actor.userId &&
        i.content.filter(b => b.type === "text").map(b => b.text).join("\n") === text)
      if (!matching) throw new Error("The objective must quote its originating human input exactly")
      args.trustedUserRequestHash = createHash("sha256").update(text).digest("hex")
    }
    return remote({ sessionId: scope.sessionId, userId: actor.userId, deviceId: actor.deviceId, operation: "teamObjective", arguments: args })
  }
  if (method === "remoteMcp/sessionAsk" || method === "remoteMcp/sessionReply" || method === "remoteMcp/sessionWaits") {
    if (!remote || actor.kind !== "user" || !actor.userId || !actor.deviceId) throw new Error("A verified Team delegation is required")
    const { machineId, waitContext: _untrustedContext, ...args } = params
    if (method === "remoteMcp/sessionAsk") args.waitContext = await waitingAssignment(operations.agents.journal, scope.sessionId, actor.userId)
    const operation = method === "remoteMcp/sessionAsk" ? "sessionAsk" : method === "remoteMcp/sessionReply" ? "sessionReply" : "sessionWaits"
    return remote({ userId: actor.userId, deviceId: actor.deviceId, sessionId: scope.sessionId, operation,
      ...(typeof machineId === "string" ? { machineId } : {}), arguments: args })
  }
  if (method.startsWith("remoteMcp/")) {
    const operation = method.slice("remoteMcp/".length)
    if (!remote || actor.kind !== "user" || !actor.userId || !actor.deviceId) throw new Error("Remote Agent delegation is unavailable")
    const { userId, deviceId } = actor
    if (operation === "fileCopy" || operation === "fileUpload" || operation === "fileDownload") {
      return dispatchRemoteFileTransfer(operation, params, machineId => (operation, args) =>
        remote({ userId, deviceId, sessionId: scope.sessionId, operation, machineId, arguments: args }), context?.signal)
    }
    if (operation === "portForward" || operation === "portForwards" || operation === "portForwardStop") {
      if (!context?.ports) throw new Error("Session port forwarding is unavailable")
      return context.ports.dispatch(operation, params, context.signal)
    }
    const lifecycle = sessionLifecycleTools.find(tool => tool.operation === operation)
    if (!lifecycle && !isRemoteSchedule(operation) && !["machines", "machine", "providerConfiguration", "providerProbe", "agentUsage", "sessions", "session", "history", "sessionCreate", "sessionSend", "sessionCancel", "sessionFork", "sessionAnswer", "workspaceCreate", "workspaceUpdate", "workspaceDelete", "gitBranches", "gitStatus", "gitDiff", "fileList", "fileReadText", "mcpServers", "mcpTools", "mcpCall", "files"].includes(operation)) throw new Error("Unsupported remote MCP operation")
    const { machineId, ...args } = params
    if (operation !== "machines" && (typeof machineId !== "string" || !machineId)) throw new Error("A target machine is required")
    if (operation === "machines" && machineId !== undefined) throw new Error("Machine discovery takes no target")
    let remoteArgs = args
    if (operation === "providerConfiguration") validateProviderConfiguration(args)
    if (operation === "providerProbe" || operation === "agentUsage") remoteArgs = validateProviderTarget(args)
    const create = operation === "sessionCreate" ? validateSessionCreate(args) : undefined
    if (create) remoteArgs = create
    if (operation === "sessionSend") remoteArgs = validateSessionSend(args)
    if (operation === "sessionCancel") remoteArgs = validateSessionCancel(args)
    if (lifecycle) {
      remoteArgs = validateSessionLifecycleTarget(args)
    }
    if (operation === "sessionFork") remoteArgs = validateSessionFork(args)
    if (operation === "sessionAnswer") {
      if (!scope.superAgent) throw new Error("A Team coordinator is required")
      remoteArgs = sessionAnswerSchema.parse(args)
    }
    if (operation === "workspaceCreate") validateWorkspaceCreate(args)
    if (operation === "workspaceUpdate") remoteArgs = validateWorkspaceUpdate(args)
    if (operation === "workspaceDelete") remoteArgs = validateWorkspaceDelete(args)
    if (operation === "gitBranches") remoteArgs = validateGitBranches(args)
    if (operation === "gitStatus") remoteArgs = validateGitStatus(args)
    if (operation === "gitDiff") remoteArgs = validateGitDiff(args)
    if (operation === "fileList") remoteArgs = validateFileList(args)
    if (operation === "fileReadText") remoteArgs = validateFileReadText(args)
    if (isRemoteSchedule(operation)) remoteArgs = remoteSchedules[operation].parse(args)
    const callRemote = (remoteOperation: RemoteMcpOperation, callArgs: Record<string, unknown>) =>
      remote({ userId, deviceId, sessionId: scope.sessionId, operation: remoteOperation, ...(typeof machineId === "string" ? { machineId } : {}), arguments: callArgs })
    if (operation === "files") return dispatchRemoteFiles(args, callRemote)
    if (operation === "sessionCreate" || operation === "sessionSend") {
      return dispatchAssignment(operations.agents.journal, scope.sessionId, actor, requestIdSchema.parse(remoteArgs.requestId), method,
        { ...remoteArgs, machineId }, ({ machineId: _boundTarget, ...bound }) => callRemote(operation, bound),
        create ? () => ({ yolo: resolveChildYolo(create.yolo, source.session.yolo) === true }) : undefined)
    }
    return callRemote(operation as RemoteMcpOperation, remoteArgs)
  }
  if (method === "catalogList") {
    const catalog = await operations.catalog.native.snapshot()
    const runtimeStatus = machineOrSuperScope
      ? await collectMachineRuntimeStatus(operations, { includeTerminals: true })
      : undefined
    return {
      ...catalog,
      sessionId: scope.sessionId,
      ...(scope.workspaceId === undefined ? {} : { workspaceId: scope.workspaceId }),
      workspaces: crossWorkspace
        ? catalog.workspaces
        : catalog.workspaces.filter(workspace => workspace.id === scope.workspaceId),
      // Machine-scoped worktrees live here; never leak other Sessions' checkouts.
      sessions: catalog.sessions.filter(worktree => worktree.sessionId === scope.sessionId),
      ...(runtimeStatus ? { runtimeStatus } : {}),
    }
  }
  if (method === "workspaceCreate") {
    if (!machineOrSuperScope) throw new Error("Workspace is outside this MCP delegation")
    return createMcpWorkspace(operations.catalog, params)
  }
  if (method === "workspaceUpdate") {
    if (!machineOrSuperScope) throw new Error("Workspace is outside this MCP delegation")
    return operations.catalog.handle({ method: "workspaceUpdate", params: validateWorkspaceUpdate(params) })
  }
  if (method === "workspaceDelete") {
    if (!machineOrSuperScope) throw new Error("Workspace is outside this MCP delegation")
    return operations.handle("workspaceDelete", validateWorkspaceDelete(params), actor)
  }
  if (method === "_deskfleet/session/list") {
    const visible = (await operations.agents.journal.list()).filter(session => sameDelegation(session, scope, crossWorkspace))
    return enrichSessionRecords(operations, visible, { includeWorktreePaths: crossWorkspace })
  }
  if (method === "_deskfleet/session/subscribe" || method === "_deskfleet/session/history" || method === "_deskfleet/input/submit") {
    if (typeof params.sessionId !== "string") throw new Error("A Session ID is required")
    const snapshot = await operations.agents.journal.read(params.sessionId)
    if (!sameDelegation(snapshot.session, scope, crossWorkspace)) throw new Error("Session is outside this MCP delegation")
    if (method !== "_deskfleet/input/submit") return operations.agents.handle(method, params, actor)
    const input = validateSessionSend(params)
    return dispatchAssignment(operations.agents.journal, scope.sessionId, actor, input.requestId, method, input,
      () => sendMcpSession(operations.agents, input, actor, { sessionId: scope.sessionId, ...(scope.superAgent && { kind: "superAgent" }) }))
  }
  if (method === "_deskfleet/session/create") {
    if (!crossWorkspace && params.workspaceId !== undefined && params.workspaceId !== scope.workspaceId) {
      throw new Error("Session is outside this MCP delegation")
    }
    // Workspace Sessions (including opt-in cross-workspace delegation) default to their own Workspace when workspaceId is omitted.
    const candidate = !machineOrSuperScope && params.workspaceId === undefined
      ? { ...params, workspaceId: scope.workspaceId }
      : params
    const parsed = validateSessionCreate(candidate)
    if (crossWorkspace && parsed.workspaceId !== undefined) {
      const catalog = await operations.catalog.native.snapshot()
      if (!catalog.workspaces.some(workspace => workspace.id === parsed.workspaceId)) {
        throw new Error(`Unknown Workspace: ${parsed.workspaceId}`)
      }
    }
    return dispatchAssignment(operations.agents.journal, scope.sessionId, actor, parsed.requestId, method, parsed,
      bound => createMcpSession(operations.agents, bound, actor, { sessionId: scope.sessionId, ...(scope.superAgent && { kind: "superAgent" }) }, operations.catalog),
      () => ({ yolo: resolveChildYolo(parsed.yolo, source.session.yolo) === true }))
  }
  const lifecycle = sessionLifecycleTools.find(tool => tool.method === method)
  if (lifecycle || method === "_deskfleet/turn/cancel" || method === "_deskfleet/session/fork") {
    if (typeof params.sessionId !== "string") throw new Error("A Session ID is required")
    if (params.sessionId === scope.sessionId && method !== "_deskfleet/session/fork") {
      throw new Error("A Session cannot cancel, stop, archive, restore, or delete itself through MCP")
    }
    const snapshot = await operations.agents.journal.read(params.sessionId)
    if (!sameDelegation(snapshot.session, scope, crossWorkspace)) throw new Error("Session is outside this MCP delegation")
    const localSource: DelegationSource = { sessionId: scope.sessionId, ...(scope.superAgent && { kind: "superAgent" }) }
    if (lifecycle) return runMcpSessionLifecycle(lifecycle, operations.agents, params, actor, localSource)
    if (method === "_deskfleet/turn/cancel") return cancelMcpSessionTurn(operations.agents, params, actor, localSource)
    return forkMcpSession(operations.agents, params, actor, localSource)
  }
  if (method === "_deskfleet/git/branches") {
    const workspaceId = !machineOrSuperScope && params.workspaceId === undefined ? scope.workspaceId : params.workspaceId
    if (typeof workspaceId !== "string" || !workspaceId.trim()) throw new Error("A Workspace ID is required")
    if (!crossWorkspace && workspaceId !== scope.workspaceId) throw new Error("Workspace is outside this MCP delegation")
    const validated = validateGitBranches({ workspaceId })
    if (crossWorkspace) {
      const catalog = await operations.catalog.native.snapshot()
      if (!catalog.workspaces.some(workspace => workspace.id === validated.workspaceId)) {
        throw new Error(`Unknown Workspace: ${validated.workspaceId}`)
      }
    }
    return operations.agents.handle("_deskfleet/git/branches", validated, actor)
  }
  if (method === "_deskfleet/git/status" || method === "_deskfleet/git/diff") {
    const validated = method === "_deskfleet/git/status" ? validateGitStatus(params) : validateGitDiff(params)
    const snapshot = await operations.agents.journal.read(validated.sessionId)
    if (!sameDelegation(snapshot.session, scope, crossWorkspace)) throw new Error("Session is outside this MCP delegation")
    return operations.agents.handle(method, validated, actor)
  }
  if (method === "providerList") return operations.providers.metadata()
  if (method === "providerProbe") {
    const { provider } = validateProviderTarget(params)
    const config = operations.providers.get(provider)
    return operations.setup.probe(config)
  }
  if (method === "_deskfleet/agent/usage") {
    const { provider } = validateProviderTarget(params)
    return operations.agents.handle("_deskfleet/agent/usage", { provider }, actor)
  }
  if (method === "_deskfleet/agent/configuration") {
    if (!crossWorkspace && params.workspaceId !== undefined && params.workspaceId !== scope.workspaceId) {
      throw new Error("Workspace is outside this MCP delegation")
    }
    const candidate = !machineOrSuperScope && params.workspaceId === undefined
      ? { ...params, workspaceId: scope.workspaceId }
      : params
    const parsed = validateProviderConfiguration(candidate)
    if (crossWorkspace && parsed.workspaceId !== undefined) {
      const catalog = await operations.catalog.native.snapshot()
      if (!catalog.workspaces.some(workspace => workspace.id === parsed.workspaceId)) {
        throw new Error(`Unknown Workspace: ${parsed.workspaceId}`)
      }
    }
    return queryMcpProviderConfiguration(operations.agents, candidate, actor)
  }
  if (method === "scheduleList") {
    const tasks = await operations.handle(method, {}, actor) as ScheduledTask[]
    return tasks.filter(task => task.workspaceId === scope.workspaceId)
  }
  if (method === "scheduleCreate") {
    if (scope.workspaceId === undefined) throw new Error("Schedules require a Workspace")
    const schedule = object(params.schedule)
    if (schedule.workspaceId !== undefined && schedule.workspaceId !== scope.workspaceId) throw new Error("Schedule is outside this MCP delegation")
    const bridged = await scheduleBridge?.prepareCreate?.({ actor, sessionId: scope.sessionId, workspaceId: scope.workspaceId, schedule })
    if (bridged?.duplicateOf) return bridged.duplicateOf
    const created = await operations.handle(method, {
      schedule: { ...schedule, workspaceId: scope.workspaceId },
      ...(bridged?.operationId ? { operationId: bridged.operationId } : {}),
      ...(bridged?.scheduleId ? { scheduleId: bridged.scheduleId } : {}),
    }, actor) as ScheduledTask
    if (bridged?.autoSubscribe) {
      await scheduleBridge?.onCreated?.({ actor, workspaceId: scope.workspaceId, task: created, deliveryPolicy: bridged.deliveryPolicy })
    }
    return created
  }
  if (["scheduleUpdate", "scheduleDelete", "scheduleRun"].includes(method)) {
    if (scope.workspaceId === undefined) throw new Error("Schedules require a Workspace")
    const tasks = await operations.handle("scheduleList", {}, actor) as ScheduledTask[]
    const task = tasks.find(task => task.id === params.scheduleId)
    if (!task || task.workspaceId !== scope.workspaceId) throw new Error("Schedule is outside this MCP delegation")
    if (method === "scheduleUpdate") {
      const changes = object(params.changes)
      if (changes.workspaceId !== undefined && changes.workspaceId !== scope.workspaceId) throw new Error("Schedule is outside this MCP delegation")
    }
    return operations.handle(method, params, actor)
  }
  if (method === "_deskfleet/super-agent/workerReport") {
    if (!scheduleBridge?.reportFeedback) throw new Error("Super Agent reporting is unavailable for this session")
    return scheduleBridge.reportFeedback({ actor, sessionId: scope.sessionId, report: params })
  }
  throw new Error("This operation is unavailable through session MCP tools")
}
