import { sessionLifecycleTools } from "@deskfleet/mcp/session-lifecycle"
import { hostedSubscription } from "../schedules/hosted-reports.ts"
import { stopSessionAssignment } from "./assignment-stop.ts"
import { sessionAssignmentStatus } from "./assignment-status.ts"
import { deliverSessionExchange } from "./exchanges.ts"
import { invokeMcp, type McpConnection, type McpInvocation } from "@deskfleet/mcp/client"
import { z } from "zod"
import type { RemoteMcpOperation } from "@deskfleet/protocol/generated/central-control"
import type { AgentActor } from "@deskfleet/protocol/agent"
import { FilesService } from "../files/service.ts"
import type { MachineOperations } from "../machine/operations.ts"
import { answerMcpSession, createMcpSession, createMcpWorkspace, queryMcpProviderConfiguration, sendMcpSession, validateGitBranches, validateGitDiff, validateGitStatus } from "./dispatch.ts"
import { cancelMcpSessionTurn, forkMcpSession, runMcpSessionLifecycle } from "./lifecycle.ts"
import {
  readBoundedTextFile, validateFileList, validateFileReadText, validateProviderTarget,
  isRemoteSchedule, remoteSchedules, validateWorkspaceDelete, validateWorkspaceUpdate,
} from "./inspection.ts"
import { readRemoteAgentSettings } from "../machine/host-settings.ts"
import { collectMachineRuntimeStatus, enrichSessionRecords } from "./telemetry.ts"

const nonEmpty = z.string().refine(v => v.trim().length > 0)
const record = z.record(z.string(), z.unknown())
const sourceSchema = z.union([
  z.strictObject({ teamId: nonEmpty, machineId: nonEmpty, sessionId: nonEmpty, kind: z.literal("superAgent").optional() }),
  z.strictObject({ teamId: nonEmpty, kind: z.literal("superAgent"), sessionId: nonEmpty }),
])

/** This service is reached only through the authenticated backend control socket. */
export class RemoteMcp {
  readonly #directory: string
  readonly #operations: MachineOperations
  readonly #closing = new AbortController()
  readonly #invoke: typeof invokeMcp
  readonly #files = new FilesService()

  constructor(directory: string, operations: MachineOperations, invoke: typeof invokeMcp = invokeMcp) {
    this.#directory = directory; this.#operations = operations; this.#invoke = invoke
  }

  close(): void {
    this.#closing.abort(new Error("Remote MCP service is stopping"))
    void this.#files.close()
  }

  async authorizePortForwarding(): Promise<void> {
    this.#closing.signal.throwIfAborted()
    if (!(await readRemoteAgentSettings(this.#directory)).allowPortForwarding) {
      throw new Error("This machine does not allow remote Agents to forward TCP ports")
    }
  }

  async authorizeFiles(
    access: "read" | "write",
    source?: { kind?: string; machineId?: string },
  ): Promise<{ allowRead: boolean; allowOperate: boolean }> {
    this.#closing.signal.throwIfAborted()
    const current = await readRemoteAgentSettings(this.#directory)
    // Match readAccess(): Super Agent may use allowSuperAgent; ordinary machine
    // peers use only the peer read/operate switches.
    const superAgent = source?.kind === "superAgent"
    const allowRead = superAgent
      ? current.allowSuperAgent || current.allowRead || current.allowOperate
      : current.allowRead || current.allowOperate
    const allowOperate = superAgent
      ? current.allowSuperAgent || current.allowOperate
      : current.allowOperate
    if (access === "write") {
      if (!allowOperate) throw new Error("This machine does not allow remote Agents to operate it")
    } else if (!allowRead) throw new Error("This machine does not allow remote Agent access")
    return { allowRead, allowOperate }
  }

  async handle(method: "remoteMcpDiscover" | "remoteMcp", value: unknown, actor: AgentActor | undefined, target: { teamId: string; machineId: string }): Promise<unknown> {
    this.#closing.signal.throwIfAborted()
    const envelope = record.parse(value)
    const { data: source } = sourceSchema.safeParse(method === "remoteMcpDiscover" ? envelope : envelope.source)
    if (!source || source.teamId !== target.teamId || actor?.kind !== "user" || !actor.userId || !actor.deviceId)
      throw new Error("Remote MCP requires a delegated user in this Team")
    const stopping = method === "remoteMcp" && envelope.operation === "sessionAssignmentStop"
    const tracking = method === "remoteMcp" && envelope.operation === "sessionAssignmentStatus"
    const exchange = method === "remoteMcp" && envelope.operation === "sessionExchangeDelivery"
    if ("machineId" in source
      ? (!exchange && !stopping && !tracking && source.machineId === target.machineId) || source.machineId !== actor.sourceMachine?.id || !actor.sourceMachine?.originId
      : actor.sourceMachine !== undefined)
      throw new Error("Remote MCP source does not match the delegated user")
    const readAccess = async () => {
      const { allowSuperAgent, allowLocalCrossWorkspace: _allowLocalCrossWorkspace, ...peerAccess } = await readRemoteAgentSettings(this.#directory)
      if ("machineId" in source) {
        if (source.kind === "superAgent") {
          return {
            allowRead: allowSuperAgent || peerAccess.allowRead,
            allowOperate: allowSuperAgent || peerAccess.allowOperate,
            allowPortForwarding: peerAccess.allowPortForwarding,
            allowSessions: allowSuperAgent || peerAccess.allowSessions,
            allowWorkspaces: allowSuperAgent || peerAccess.allowWorkspaces,
          }
        }
        return peerAccess
      }
      return { allowRead: allowSuperAgent, allowOperate: allowSuperAgent, allowPortForwarding: false, allowSessions: allowSuperAgent, allowWorkspaces: allowSuperAgent }
    }
    if (method === "remoteMcpDiscover") {
      const discovered = await readAccess()
      const includeStatus = discovered.allowRead || discovered.allowOperate || discovered.allowSessions || discovered.allowWorkspaces
      if (!includeStatus) return discovered
      const status = await collectMachineRuntimeStatus(this.#operations, { includeTerminals: false })
      return { ...discovered, status }
    }
    if (stopping || exchange || tracking) {
      const sameMachine = "machineId" in source && source.machineId === target.machineId
      if (!sameMachine && !(await readAccess()).allowSessions) throw new Error("Session collaboration access was withdrawn")
      if (tracking) return sessionAssignmentStatus(this.#operations.agents.journal, source, sameMachine, actor, envelope.arguments)
      if (stopping) return stopSessionAssignment(this.#operations.agents, source, sameMachine, actor, envelope.arguments)
      return deliverSessionExchange(this.#operations.agents, source, sameMachine,
        (await readRemoteAgentSettings(this.#directory)).allowLocalCrossWorkspace, envelope.arguments, actor, this.#operations.catalog)
    }
    const operation = envelope.operation as RemoteMcpOperation
    const lifecycle = sessionLifecycleTools.find(tool => tool.operation === operation)
    const params = record.parse(envelope.arguments)
    if (operation === "portForward") {
      if (!("machineId" in source)) throw new Error("A source machine is required for port forwarding")
      z.strictObject({}).parse(params)
      await this.authorizePortForwarding()
      return { allowed: true }
    }
    if (operation === "filePeer") {
      if (!("machineId" in source)) throw new Error("A source machine is required for file transfer")
      const { access } = z.strictObject({ access: z.enum(["read", "write"]).optional() }).parse(params)
      const current = await this.authorizeFiles(access ?? "read", source)
      return { allowed: true, ...current }
    }
    const rawFileParams = record.safeParse(params.params).data
    // The backend authenticates the source registration and stamps the delegated actor.
    const fileOwner = JSON.stringify([source.teamId, actor.sourceMachine?.originId, actor.sourceMachine?.id,
      source.kind, source.sessionId, actor.userId, actor.deviceId])
    const isFileCleanup = ((operation === "filesRead" && params.method === "closeRead")
      || (operation === "filesWrite" && params.method === "abort")) && this.#files.ownsCleanup(params.method, rawFileParams, fileOwner)
    const authorize = async () => {
      this.#closing.signal.throwIfAborted()
      const current = await readAccess()
      if (lifecycle || operation === "sessionCreate" || operation === "sessionSend"
        || operation === "sessionCancel" || operation === "sessionFork" || operation === "sessionAnswer"
        || (isRemoteSchedule(operation) && operation !== "schedules")) {
        if (!current.allowSessions) throw new Error("This machine does not allow remote Agents to start or message Sessions on it")
      } else if (operation === "workspaceCreate" || operation === "workspaceUpdate" || operation === "workspaceDelete") {
        if (!current.allowWorkspaces) throw new Error("This machine does not allow remote Agents to create Workspaces on it")
      } else if (operation === "mcpCall" || operation === "filesWrite") {
        if (!current.allowOperate) throw new Error("This machine does not allow remote Agents to operate it")
      } else if (operation === "mcpServers" || operation === "mcpTools" || operation === "filesRead" || operation === "fileList" || operation === "fileReadText") {
        if (!current.allowRead && !current.allowOperate) throw new Error("This machine does not allow remote Agent access")
      } else if (operation === "providerConfiguration" || operation === "providerProbe" || operation === "agentUsage" || operation === "schedules") {
        if (!current.allowRead && !current.allowSessions) throw new Error("This machine does not allow remote Agents to inspect Agent configurations")
      } else if (operation === "machine") {
        if (!current.allowRead && !current.allowSessions && !current.allowWorkspaces) throw new Error("This machine does not allow remote Agents to read it")
      } else if (!current.allowRead) throw new Error("This machine does not allow remote Agents to read it")
      return current
    }
    const access = isFileCleanup ? undefined : await authorize()
    if (lifecycle) return runMcpSessionLifecycle(lifecycle, this.#operations.agents, params, actor, source)
    switch (operation) {
      case "machine": {
        z.strictObject({}).parse(params)
        const runtimeStatus = (access?.allowRead || access?.allowSessions)
          ? await collectMachineRuntimeStatus(this.#operations, { includeTerminals: true })
          : undefined
        return {
          catalog: await this.#operations.catalog.native.snapshot(),
          providers: this.#operations.providers.metadata(),
          access,
          ...(runtimeStatus ? { runtimeStatus } : {}),
        }
      }
      case "providerConfiguration":
        return queryMcpProviderConfiguration(this.#operations.agents, params, actor)
      case "sessions": {
        const { workspaceId } = z.strictObject({ workspaceId: nonEmpty.optional() }).parse(params)
        const list = (await this.#operations.agents.journal.list()).filter(session => workspaceId === undefined || session.workspaceId === workspaceId)
        return enrichSessionRecords(this.#operations, list, { includeWorktreePaths: true })
      }
      case "session":
        return this.#operations.agents.handle("_deskfleet/session/subscribe", z.strictObject({ sessionId: nonEmpty }).parse(params), actor)
      case "history":
        return this.#operations.agents.handle("_deskfleet/session/history", z.strictObject({
          sessionId: nonEmpty,
          afterSeq: z.string().regex(/^[0-9]+$/u, "afterSeq must be a nonnegative sequence string"),
          limit: z.number().int().min(1).max(200).optional(),
        }).parse(params), actor)
      case "sessionCreate":
        return createMcpSession(this.#operations.agents, params, actor, source, this.#operations.catalog)
      case "sessionSend":
        return sendMcpSession(this.#operations.agents, params, actor, source)
      case "sessionCancel":
        return cancelMcpSessionTurn(this.#operations.agents, params, actor, source)
      case "sessionFork":
        return forkMcpSession(this.#operations.agents, params, actor, source)
      case "sessionAnswer":
        return answerMcpSession(this.#operations.agents, params, actor, source)
      case "workspaceCreate":
        return createMcpWorkspace(this.#operations.catalog, params)
      case "workspaceUpdate":
        return this.#operations.catalog.handle({ method: "workspaceUpdate", params: validateWorkspaceUpdate(params) })
      case "workspaceDelete":
        return this.#operations.handle("workspaceDelete", validateWorkspaceDelete(params), actor)
      case "fileList": {
        const { path } = validateFileList(params)
        return (await this.#files.call("list", path !== undefined ? { path } : {})).value
      }
      case "fileReadText":
        return readBoundedTextFile(validateFileReadText(params))
      case "schedules": {
        const { workspaceId } = remoteSchedules[operation].parse(params)
        const tasks = await this.#operations.handle("scheduleList", {}, actor) as { workspaceId: string }[]
        return workspaceId === undefined ? tasks : tasks.filter(task => task.workspaceId === workspaceId)
      }
      case "scheduleCreate": {
        const { workspaceId, schedule, operationId } = remoteSchedules[operation].parse(params)
        const subscription = !("machineId" in source) && typeof envelope.scheduleSubscription === "string"
          ? { [hostedSubscription]: envelope.scheduleSubscription, scheduleId: operationId }
          : {}
        return this.#operations.handle("scheduleCreate", { operationId, schedule: { ...schedule, workspaceId }, ...subscription }, actor)
      }
      case "scheduleUpdate":
      case "scheduleDelete":
      case "scheduleRun":
        return this.#operations.handle(operation, remoteSchedules[operation].parse(params), actor)
      case "providerProbe": {
        const { provider } = validateProviderTarget(params)
        const config = this.#operations.providers.get(provider)
        return this.#operations.setup.probe(config)
      }
      case "agentUsage": {
        const { provider } = validateProviderTarget(params)
        return this.#operations.agents.handle("_deskfleet/agent/usage", { provider }, actor)
      }
      case "gitBranches":
        return this.#operations.agents.handle("_deskfleet/git/branches", validateGitBranches(params), actor)
      case "gitStatus":
        return this.#operations.agents.handle("_deskfleet/git/status", validateGitStatus(params), actor)
      case "gitDiff":
        return this.#operations.agents.handle("_deskfleet/git/diff", validateGitDiff(params), actor)
      case "mcpServers":
        z.strictObject({}).parse(params)
        return this.#operations.mcpServers?.snapshot().servers.filter(server => server.enabled).map(({ id, name, transport }) => ({ id, name, transport })) ?? []
      case "mcpTools":
      case "mcpCall": {
        const parsed = operation === "mcpTools"
          ? z.strictObject({ serverId: nonEmpty, cursor: nonEmpty.optional() }).parse(params)
          : z.strictObject({ serverId: nonEmpty, name: nonEmpty, arguments: record.default({}) }).parse(params)
        const request: McpInvocation = "name" in parsed
          ? { kind: "call", name: parsed.name, arguments: parsed.arguments }
          : { kind: "list", ...(parsed.cursor !== undefined ? { cursor: parsed.cursor } : {}) }
        const servers = this.#operations.mcpServers
        const config = servers?.snapshot().servers.find(server => server.id === parsed.serverId && server.enabled)
        if (!config || !servers) throw new Error("Enabled MCP server was not found")
        const revision = servers.snapshot().revision
        const connection: McpConnection = servers.connection(config, this.#directory)
        const httpTarget = config.transport === "http" ? { url: config.url, headers: { ...config.headers } } : undefined
        return this.#invoke(
          connection,
          request,
          AbortSignal.any([this.#closing.signal, AbortSignal.timeout(45_000)]),
          async () => {
            await authorize()
            if (servers.snapshot().revision !== revision) throw new Error("MCP server settings changed; discover its tools again")
          },
          httpTarget ? detected => servers.recordDetectedProtocol(config.id, httpTarget, detected) : undefined,
        )
      }
      case "filesRead": {
        const { method: fileMethod, params: fileParams } = z.strictObject({
          method: z.enum(["list", "stat", "openRead", "read", "closeRead"]),
          params: record.default({}),
        }).parse(params)
        const reply = await this.#files.call(fileMethod, fileParams as never, undefined, { owner: fileOwner })
        return reply.data ? { value: reply.value, data: Buffer.from(reply.data).toString("base64") } : { value: reply.value }
      }
      case "filesWrite": {
        const { method: fileMethod, params: fileParams, data } = z.strictObject({
          method: z.enum(["begin", "mkdir", "write", "finish", "commit", "abort"]),
          params: record.default({}),
          data: z.string().optional(),
        }).parse(params)
        if (fileMethod === "begin" && "sessionId" in fileParams) throw new Error("Session attachment uploads are not supported over remote MCP")
        const reply = await this.#files.call(fileMethod, fileParams as never, data !== undefined ? Buffer.from(data, "base64") : undefined, { owner: fileOwner })
        return { value: reply.value }
      }
      default: throw new Error("Unsupported remote MCP operation")
    }
  }
}
