import { spawn, type ChildProcess } from "node:child_process"
import { Readable, Writable } from "node:stream"
import * as acp from "@agentclientprotocol/sdk/unstable"
import { formatErrorMessage } from "@deskfleet/protocol/error-message"
import { agentAuthStatus, AUTH_STATUS_UPDATE_METHOD } from "./auth-status.ts"
import { createAcpFilesystem } from "./filesystem.ts"
import { launchProviderCommand } from "./process.ts"
import { AcpModelReasoning } from "./reasoning-effort.ts"
import { AcpSessionModes } from "./session-modes.ts"
import { AcpSessionScope } from "./session-scope.ts"
import type {
  AcpConnectOptions,
  AcpExtensionContext,
  AgentClient,
  AgentConnection,
  AgentProcess,
  AgentProvider,
} from "./types.ts"

export function supportsSteering(initialization: acp.InitializeResponse): boolean {
  const steering = initialization._meta?.steering
  return typeof steering === "object" && steering !== null
    && "supported" in steering && steering.supported === true
    && "supportsPromptRequired" in steering && steering.supportsPromptRequired === true
}

/** A saved conversation can continue through `session/resume` or, when that is absent, `session/load`. */
export function canContinueSession(initialization: acp.InitializeResponse): boolean {
  const capabilities = initialization.agentCapabilities
  return !!capabilities?.sessionCapabilities?.resume || capabilities?.loadSession === true
}

function choiceValues(option: acp.SessionConfigOption | undefined): string[] {
  if (!option || option.type !== "select") return []
  return option.options.flatMap(value => "group" in value ? value.options : [value]).map(value => value.value)
}

function withModelValue(options: acp.SessionConfigOption[], modelId: string): acp.SessionConfigOption[] {
  return options.map(option => option.type === "select" && (option.category === "model" || option.id === "model")
    ? { ...option, currentValue: modelId } : option)
}

function forceKillProcess(child: ChildProcess): void {
  if (process.platform === "win32" && child.pid !== undefined && child.exitCode === null) {
    const killer = spawn("taskkill.exe", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true })
    const fallback = () => { if (child.exitCode === null) child.kill("SIGKILL") }
    killer.once("error", fallback)
    killer.once("exit", fallback)
    killer.unref()
    return
  }
  child.kill("SIGKILL")
}

const MAX_INFLIGHT_UPDATES = 64
const RESUME_INFLIGHT_UPDATES = 16

export async function connectAcpProcess(launch: AgentProcess, client: AgentClient, options: AcpConnectOptions = {}): Promise<AgentConnection> {
  client.signal?.throwIfAborted()
  let replayingHistory = false
  let inFlightUpdates = 0
  let stdoutClosed = false
  let resumeStdoutReads: (() => void) | undefined
  const releaseStdoutBackpressure = () => {
    const wake = resumeStdoutReads
    resumeStdoutReads = undefined
    wake?.()
  }
  const deliverUpdate = async (notification: acp.SessionNotification): Promise<void> => {
    inFlightUpdates++
    try {
      await client.onUpdate(notification)
    } finally {
      inFlightUpdates--
      if (inFlightUpdates <= RESUME_INFLIGHT_UPDATES) releaseStdoutBackpressure()
    }
  }
  const extensions = options.extensions ?? []
  const sessionConfigMetaKeys = extensions.flatMap(extension => extension.sessionConfigMetaKeys ?? [])
  const sessionModes = new AcpSessionModes()
  const reasoning = new AcpModelReasoning(sessionConfigMetaKeys)
  const child = spawn(launch.command, launch.args ?? [], {
    cwd: client.inferenceOnly?.cwd ?? launch.cwd,
    env: Object.fromEntries(
      [...Object.entries(process.env), ...Object.entries(launch.env ?? {})]
        .map(([key, value]) => [process.platform === "win32" ? key.toUpperCase() : key, value]),
    ),
    stdio: ["pipe", "pipe", "inherit"],
    // Hide this Agent's console when the daemon runs inside a GUI process.
    // Adapters must also hide each console subprocess they launch.
    windowsHide: true,
  })
  const exited = new Promise<void>(resolve => child.once("close", () => resolve()))
  let providerSessionId: string | undefined
  const sessionScope = new AcpSessionScope()
  const filesystem = createAcpFilesystem(id => sessionScope.require(id))
  const terminals = client.inferenceOnly ? undefined : client.terminals?.createController(
    id => sessionScope.require(id),
    id => sessionScope.cwd(id),
    client.terminals.env,
  )
  const rememberSession = (sessionId: string | undefined) => { if (sessionId) providerSessionId = sessionId }
  const scopedRequestElicitation: AgentClient["requestElicitation"] = !client.inferenceOnly && client.requestElicitation
    ? (params, signal) => {
      if ("sessionId" in params && typeof params.sessionId === "string") sessionScope.require(params.sessionId)
      return client.requestElicitation!(params, signal)
    }
    : undefined
  let clientApp = acp.client({ name: "deskfleet" })
    .onNotification(acp.methods.client.session.update, async ({ params }) => {
      // session/load replays history before its response. This handler runs
      // synchronously when that notification is read, so the flag still covers
      // the replay and is clear before any later notification is read.
      try {
        if (client.inferenceOnly && (params.update.sessionUpdate === "tool_call" || params.update.sessionUpdate === "tool_call_update"
          || params.update.sessionUpdate === "subagent_update")) throw new Error("The routing agent attempted to use an execution tool")
        if (replayingHistory) {
          if (params.update.sessionUpdate === "subagent_update") {
            if (client.capabilities?.subagents) {
              for (const id of sessionScope.restore(params.sessionId, params.update)) client.onSubagentSession?.(id)
            }
            return
          }
          // History can reference children before their association, or sessions
          // that no longer exist. It grants no callback access and is already in
          // our journal. Only the root's current catalogs need restoration.
          if (!sessionScope.isRoot(params.sessionId) || params.update.sessionUpdate !== "config_option_update"
            && params.update.sessionUpdate !== "current_mode_update" && params.update.sessionUpdate !== "available_commands_update") return
        }
        sessionScope.require(params.sessionId)
        if (params.update.sessionUpdate === "subagent_update") {
          if (!client.capabilities?.subagents) return
          sessionScope.associate(params.sessionId, params.update)
          client.onSubagentSession?.(params.update.sessionId)
        }
        if (params.update.sessionUpdate === "session_message") {
          if (params.update.senderSessionId) sessionScope.require(params.update.senderSessionId)
          if (params.update.recipientSessionId) sessionScope.require(params.update.recipientSessionId)
        }
        if (!sessionScope.isRoot(params.sessionId)) {
          await deliverUpdate(params)
          return
        }
        const notified = sessionModes.notification(params)
        if (notified.update.sessionUpdate !== "config_option_update") {
          await deliverUpdate(notified)
        } else {
          const projected = reasoning.project({ configOptions: notified.update.configOptions })
          await deliverUpdate(projected.configOptions === notified.update.configOptions ? notified : {
            ...notified,
            update: { sessionUpdate: "config_option_update", configOptions: projected.configOptions ?? [] },
          })
        }
      } catch (error) {
        connection.close(error)
      }
    })
    .onNotification(acp.methods.client.elicitation.complete, async ({ params }) => {
      await client.completeElicitation?.(params)
    })
    .onRequest(acp.methods.client.session.requestPermission, async ({ params, signal }) => {
      sessionScope.require(params.sessionId)
      if (client.inferenceOnly || !client.requestPermission) return { outcome: { outcome: "cancelled" } }
      try {
        return await client.requestPermission(params, signal)
      } catch (error) {
        connection.close(error)
        throw error
      }
    })
    .onRequest(acp.methods.client.elicitation.create, async ({ params, signal }) => {
      const sessionId = "sessionId" in params && typeof params.sessionId === "string" ? params.sessionId : undefined
      if (!scopedRequestElicitation || !sessionId
        || (acp.CreateElicitationRequest.isUrl(params) && !client.completeElicitation)) return { action: "cancel" }
      sessionScope.require(sessionId)
      try {
        return await scopedRequestElicitation(params, signal)
      } catch (error) {
        connection.close(error)
        throw error
      }
    })
  if (!client.inferenceOnly) {
    clientApp = clientApp
      .onRequest(acp.methods.client.fs.readTextFile, ({ params, signal }) => filesystem.readTextFile(params, signal))
      .onRequest(acp.methods.client.fs.writeTextFile, ({ params, signal }) => filesystem.writeTextFile(params, signal))
  }
  if (client.onAuthStatus) {
    clientApp = clientApp.onNotification(AUTH_STATUS_UPDATE_METHOD, (params: unknown) => params, async ({ params }) => {
      try {
        const status = agentAuthStatus(params)
        if (status) await client.onAuthStatus!(status)
      } catch (error) {
        connection.close(error)
      }
    })
  }
  if (terminals) {
    clientApp = clientApp
      .onRequest(acp.methods.client.terminal.create, ({ params, signal }) => terminals.create(params, signal))
      .onRequest(acp.methods.client.terminal.output, ({ params, signal }) => terminals.output(params, signal))
      .onRequest(acp.methods.client.terminal.waitForExit, ({ params, signal }) => terminals.waitForExit(params, signal))
      .onRequest(acp.methods.client.terminal.kill, ({ params, signal }) => terminals.kill(params, signal))
      .onRequest(acp.methods.client.terminal.release, ({ params, signal }) => terminals.release(params, signal))
  }
  const extensionContext: AcpExtensionContext = {
    getSessionId: () => providerSessionId,
    cwd: client.terminals?.cwd ?? launch.cwd,
    capabilities: client.capabilities,
    onUpdate: notification => deliverUpdate(notification),
    ...(scopedRequestElicitation ? { requestElicitation: scopedRequestElicitation } : {}),
    close: error => connection.close(error),
  }
  for (const extension of client.inferenceOnly ? [] : extensions) {
    for (const [method, announce] of Object.entries(extension.subagentAnnouncements ?? {})) {
      clientApp = clientApp.onNotification(method, (params: unknown) => params, ({ params }) => {
        const child = announce(params)
        if (!child) return
        try {
          sessionScope.associate(child.parentSessionId, {
            sessionId: child.childSessionId,
            ...(child.cwd === undefined ? {} : { cwd: child.cwd }),
          })
          client.onSubagentSession?.(child.childSessionId)
        } catch (error) {
          // A stray announcement must not close the connection; the child's own
          // updates still fail session scope if the association did not happen.
          console.error(`${method}: could not associate an announced subagent`, error)
        }
      })
    }
    if (extension.notifications) {
      for (const [method, handler] of Object.entries(extension.notifications)) {
        clientApp = clientApp.onNotification(method, (params: unknown) => params, async ({ params }) => {
          try {
            await handler(params, extensionContext)
          } catch (error) {
            connection.close(error)
          }
        })
      }
    }
    if (extension.requests && (!extension.requestsRequireElicitation || scopedRequestElicitation)) {
      for (const [method, handler] of Object.entries(extension.requests)) {
        clientApp = clientApp.onRequest(method, (params: unknown) => params, async ({ params, signal }) => {
          try {
            return await handler(params, signal, extensionContext)
          } catch (error) {
            connection.close(error)
            throw error
          }
        })
      }
    }
  }
  const rawStdout = Readable.toWeb(child.stdout!) as ReadableStream<Uint8Array>
  const stdoutReader = rawStdout.getReader()
  const gatedStdout = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (inFlightUpdates >= MAX_INFLIGHT_UPDATES && !stdoutClosed) {
        await new Promise<void>(resolve => { resumeStdoutReads = resolve })
      }
      if (stdoutClosed) {
        controller.close()
        return
      }
      const { value, done } = await stdoutReader.read()
      if (done) {
        stdoutClosed = true
        controller.close()
        return
      }
      if (value) controller.enqueue(value)
    },
    cancel(reason) {
      stdoutClosed = true
      releaseStdoutBackpressure()
      return stdoutReader.cancel(reason)
    },
  }, { highWaterMark: 1 })
  const connection = clientApp.connect(acp.ndJsonStream(
    Writable.toWeb(child.stdin!),
    gatedStdout,
  ))

  child.once("error", error => {
    connection.close(new Error(`Could not start ${launch.command}: ${error.message}`, { cause: error }))
  })
  child.once("exit", (code, signal) => {
    connection.close(new Error(`ACP process exited (${signal ?? code})`))
  })

  let finishSession: typeof acp.methods.agent.session.close | typeof acp.methods.agent.session.delete | undefined
  let closing: Promise<void> | undefined
  function close(): Promise<void> {
    if (closing) return closing
    const activeSessionId = sessionScope.active
    closing = (async () => {
      if (finishSession && activeSessionId && !connection.signal.aborted && !client.signal?.aborted && child.exitCode === null) {
        let timer: ReturnType<typeof setTimeout> | undefined
        try {
          await Promise.race([
            connection.agent.request(finishSession, { sessionId: activeSessionId }),
            new Promise<void>(resolve => {
              timer = setTimeout(resolve, 2_000)
              timer.unref()
            }),
          ])
        } catch {
          // Proceed with process teardown if the session already ended.
        } finally {
          clearTimeout(timer)
        }
      }
      client.signal?.removeEventListener("abort", abort)
      stdoutClosed = true
      releaseStdoutBackpressure()
      child.stdin!.end()
      connection.close()
      sessionScope.clear()
      // Give adapters time to stop their own agent subprocesses after stdin EOF.
      const timeout = setTimeout(() => forceKillProcess(child), 10_000)
      timeout.unref()
      const results = await Promise.allSettled([exited.finally(() => clearTimeout(timeout)), terminals?.close()])
      for (const result of results) if (result.status === "rejected") throw result.reason
    })()
    return closing
  }
  const abort = () => {
    connection.close(client.signal?.reason)
    void close().catch(error => console.error("ACP close failed", error))
  }
  client.signal?.addEventListener("abort", abort, { once: true })
  if (client.signal?.aborted) abort()
  void connection.closed.then(async () => {
    sessionScope.clear()
    const reason: unknown = connection.signal.reason
    try {
      client.onClose?.(reason instanceof Error ? reason : new Error(reason != null ? formatErrorMessage(reason) : "ACP connection closed", { cause: reason }))
    } finally {
      await close()
    }
  }).catch(error => console.error("ACP close callback failed", error))

  const timeout = setTimeout(() => {
    connection.close(new Error(`${launch.command} ACP initialization timed out`))
  }, 30_000)
  timeout.unref()
  try {
    const initialization = await connection.agent.request(acp.methods.agent.initialize, {
      protocolVersion: acp.PROTOCOL_VERSION,
      clientInfo: { name: "deskfleet", title: "DeskFleet", version: "0.40.0" },
      clientCapabilities: {
        ...(client.inferenceOnly ? { _meta: options.clientCapabilities?._meta } : options.clientCapabilities),
        session: {
          ...(client.capabilities?.configOptions ? { configOptions: { boolean: {} } } : {}),
          ...(client.capabilities?.compaction ? { compaction: {} } : {}),
          ...(client.capabilities?.notices ? { notices: {} } : {}),
          // ACP 2.16 reports turn tokens via session/update `token_usage`.
          tokenUsage: {},
        },
        ...(client.capabilities?.plans ? { plan: {} } : {}),
        ...(client.capabilities?.subagents ? { subagents: {} } : {}),
        fs: { readTextFile: !client.inferenceOnly, writeTextFile: !client.inferenceOnly },
        ...(terminals ? { terminal: true } : { terminal: false }),
        ...(scopedRequestElicitation ? { elicitation: { form: {}, ...(client.completeElicitation ? { url: {} } : {}) } } : {}),
      },
    })
    if (initialization.protocolVersion !== acp.PROTOCOL_VERSION) {
      throw new Error(`${launch.command} uses unsupported ACP protocol version ${initialization.protocolVersion}`)
    }
    const sessions = initialization.agentCapabilities?.sessionCapabilities
    if (client.inferenceOnly && sessions?.delete) finishSession = acp.methods.agent.session.delete
    else if (sessions?.close) finishSession = acp.methods.agent.session.close
    await options.afterInitialize?.(initialization, connection.agent)
    const present = <T extends acp.NewSessionResponse | acp.LoadSessionResponse | acp.SetSessionConfigOptionResponse>(
      sessionId: string, response: T,
    ): T => {
      reasoning.remember(response)
      return reasoning.project(sessionModes.response(sessionId, response))
    }
    return {
      initialization,
      async newSession(params) {
        sessionScope.begin()
        const checkpoint = terminals?.checkpoint()
        try {
          const created = await connection.agent.request(acp.methods.agent.session.new, params)
          sessionScope.complete(created.sessionId)
          rememberSession(created.sessionId)
          return present(created.sessionId, created)
        } catch (error) {
          sessionScope.fail()
          if (checkpoint) await terminals!.rollback(checkpoint)
          throw error
        }
      },
      async forkSession(params) {
        if (!initialization.agentCapabilities?.sessionCapabilities?.fork) throw new Error("The agent does not support session fork")
        sessionScope.begin()
        const checkpoint = terminals?.checkpoint()
        try {
          const forked = await connection.agent.request(acp.methods.agent.session.fork, params)
          if (forked.sessionId === params.sessionId) throw new Error("The agent returned the source session instead of a fork")
          sessionScope.complete(forked.sessionId)
          rememberSession(forked.sessionId)
          return present(forked.sessionId, forked)
        } catch (error) {
          sessionScope.fail()
          if (checkpoint) await terminals!.rollback(checkpoint)
          throw error
        }
      },
      async setConfigOption(params, knownOptions) {
        const current = reasoning.listed(knownOptions) ?? []
        const kind = reasoning.kind(params.configId, current)
        if (kind === "effort" || kind === "model") {
          if (typeof params.value !== "string") throw new Error(`The Agent does not offer this ${kind === "effort" ? "reasoning effort" : "model"}`)
          const option = current.find(option => option.id === params.configId)
          if (!choiceValues(option).includes(params.value)) {
            throw new Error(`The Agent does not offer this ${kind === "effort" ? "reasoning effort" : "model"}`)
          }
          if (kind === "effort") {
            await connection.agent.request(acp.methods.agent.session.setMode, { sessionId: params.sessionId, modeId: params.value })
            reasoning.noteEffort(params.value)
            return present(params.sessionId, { configOptions: current })
          }
          const switched = await connection.agent.request<unknown>("session/set_model", { sessionId: params.sessionId, modelId: params.value })
          reasoning.remember(switched)
          const advertised = typeof switched === "object" && switched !== null && "configOptions" in switched
            ? switched.configOptions as acp.SessionConfigOption[] | null | undefined : undefined
          return present(params.sessionId, {
            ...(typeof switched === "object" && switched !== null ? switched : {}),
            configOptions: advertised ?? withModelValue(current, params.value),
          })
        }
        const updated = await sessionModes.setConfigOption(
          params,
          request => connection.agent.request(acp.methods.agent.session.setMode, request),
          request => connection.agent.request(acp.methods.agent.session.setConfigOption, request),
          knownOptions,
        )
        reasoning.remember(updated)
        return reasoning.project(updated)
      },
      async resume(params) {
        sessionScope.begin(params.sessionId)
        const checkpoint = terminals?.checkpoint()
        try {
          rememberSession(params.sessionId)
          const capabilities = initialization.agentCapabilities
          if (capabilities?.sessionCapabilities?.resume) {
            const resumed = await connection.agent.request(acp.methods.agent.session.resume, params)
            sessionScope.complete(params.sessionId)
            return present(params.sessionId, resumed)
          }
          if (!capabilities?.loadSession) throw new Error("The agent does not support session resume")
          replayingHistory = true
          try {
            const loaded = await connection.agent.request(acp.methods.agent.session.load, {
              sessionId: params.sessionId,
              cwd: params.cwd,
              mcpServers: params.mcpServers ?? [],
              ...(params.additionalDirectories?.length ? { additionalDirectories: params.additionalDirectories } : {}),
              ...(params.systemPrompt ? { systemPrompt: params.systemPrompt } : {}),
              ...(params._meta ? { _meta: params._meta } : {}),
            })
            sessionScope.complete(params.sessionId)
            return present(params.sessionId, loaded)
          } finally {
            replayingHistory = false
          }
        } catch (error) {
          sessionScope.fail()
          if (checkpoint) await terminals!.rollback(checkpoint)
          throw error
        }
      },
      async prompt(params) {
        rememberSession(params.sessionId)
        return connection.agent.request(acp.methods.agent.session.prompt, params)
      },
      async steer(params, deliveryId) {
        rememberSession(params.sessionId)
        if (!supportsSteering(initialization)) throw new Error("The agent does not support steering without a new turn")
        const result = await connection.agent.request("_session/steering", {
          ...params,
          _meta: { ...params._meta, steering: { idleBehavior: "promptRequired" }, deskfleet: { deliveryId } },
        })
        const outcome = typeof result === "object" && result !== null && "outcome" in result ? result.outcome : undefined
        if (outcome === "injected") return { outcome: "injected" }
        if (outcome === "promptRequired") return { outcome: "inactive" }
        // A failed/unknown delivery is not evidence that the input was unconsumed.
        throw new Error(`Steering delivery was not confirmed (${String(outcome)})`)
      },
      cancel: sessionId => connection.agent.notify(acp.methods.agent.session.cancel, { sessionId }),
      close,
    }
  } catch (error) {
    await close()
    throw error
  } finally {
    clearTimeout(timeout)
  }
}

/** Standard generic ACP provider for any user-installed compliant ACP executable. */
export const standardAcpProvider: AgentProvider = {
  id: "acp",
  connect: (config, client) => connectAcpProcess(launchProviderCommand(config.binaryPath || "acp-agent", [], config.env), client),
}
