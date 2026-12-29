import { Deferred } from "@deskfleet/client/core/deferred"
import type { AgentSignalingApi } from "@deskfleet/client/agent"
import type { AgentMethod, AgentMethods } from "@deskfleet/protocol/agent"
import type { GitChangedNotification } from "@deskfleet/protocol/git"
import { cloneFnJSON } from "@vueuse/core"
import { ref } from "vue"
import { AgentClient, type AgentConnectionState, type AgentNotification } from "../services/agent-client.ts"
import { AgentHistoryStream } from "../services/agent-history-stream.ts"
import { useAgentSessionGit } from "./agent-sessions-git.ts"

interface ChannelOptions {
  api: AgentSignalingApi
  isDisposed(): boolean
  stateChanged: ConstructorParameters<typeof AgentClient>[1]
  notification(message: AgentNotification): void
  request: NonNullable<ConstructorParameters<typeof AgentClient>[3]>
}

/** One connection generation owns the handshake, subscriptions and viewer presence.
 * Losing it never clears the store's durable journal or pending commands. */
export function useAgentSessionChannel({ api, isDisposed, stateChanged, notification, request }: ChannelOptions) {
  const state = ref<AgentConnectionState>("idle")
  const sessionPresence = ref<Record<string, string[]>>({})
  const historyStream = new AgentHistoryStream(api)
  const subscribed = new Map<string, { mode: "full" | "control" }>()
  let connectionGeneration = 0
  let attendanceAttempt = 0
  let initialized: Promise<void> | null = null

  const client = new AgentClient(api, (next, detail, reason) => {
    state.value = next
    if (next === "error" || next === "idle") {
      connectionGeneration++
      initialized = null
      historyStream.close()
      clearGitSubscriptions()
      subscribed.clear()
      sessionPresence.value = {}
    }
    stateChanged(next, detail, reason)
  }, message => {
    if (message.method === "_deskfleet/session/presence") {
      const { sessionId, userIds } = message.params as { sessionId: string; userIds: string[] }
      if (userIds.length) sessionPresence.value[sessionId] = userIds
      else delete sessionPresence.value[sessionId]
    } else if (message.method === "_deskfleet/git/changed") gitChanged(message.params as GitChangedNotification)
    else notification(message)
  }, request)

  const { gitChanged, clearGitSubscriptions, ...git } = useAgentSessionGit({
    call,
    connectionGeneration: () => connectionGeneration,
    canUnsubscribe: generation => !isDisposed() && generation === connectionGeneration && state.value === "connected",
    unsubscribe: subscriptionId => client.call("_deskfleet/git/unsubscribe", { subscriptionId }),
  })

  function unsubscribe(id: string, mode: "all" | "transcript" = "all"): void {
    const entry = subscribed.get(id)
    if (!entry || (mode === "transcript" && entry.mode === "control")) return
    if (mode === "all") subscribed.delete(id)
    else entry.mode = "control"
    if (isDisposed() || state.value !== "connected") return
    void client.call("_deskfleet/session/unsubscribe", mode === "transcript" ? { sessionId: id, mode } : { sessionId: id }).catch(() => {})
  }

  function offlineHistory() {
    return api.history && !api.history.available() && state.value !== "connected" ? api.history : undefined
  }

  function initialize(): Promise<void> {
    if (initialized) return initialized
    // call() connects synchronously and can wake another reader before it returns.
    const attempt = new Deferred()
    initialized = attempt.promise
    void client.call<void>("initialize", {
      protocolVersion: 1, clientInfo: { name: "deskfleet", title: "DeskFleet", version: "0.39.3" }, clientCapabilities: {},
    }).then(attempt.resolve, reason => {
      if (initialized === attempt.promise) initialized = null
      attempt.reject(reason)
    })
    return attempt.promise
  }
  async function call<M extends AgentMethod>(method: M, params: AgentMethods[M]["params"]): Promise<AgentMethods[M]["result"]> {
    const requestParams = cloneFnJSON(params)
    const controlled = api.control?.(method, requestParams, state.value)
    if (controlled) return controlled
    const history = offlineHistory()
    if (history) {
      if (method === "_deskfleet/session/list") return await history.list() as AgentMethods[M]["result"]
      if (method === "_deskfleet/session/subscribe") return await history.snapshot((requestParams as { sessionId: string }).sessionId) as AgentMethods[M]["result"]
      if (method === "_deskfleet/session/history") {
        const page = requestParams as AgentMethods["_deskfleet/session/history"]["params"]
        return await history.events(page.sessionId, page.afterSeq, page.limit ?? 100, false, page.contentPage ?? 0, page.tail) as AgentMethods[M]["result"]
      }
      throw new Error("The machine is offline")
    }
    await initialize()
    if (method === "_deskfleet/session/subscribe") {
      const sessionId = (requestParams as { sessionId: string }).sessionId
      const entry = { mode: "full" as const }
      subscribed.set(sessionId, entry)
      return client.call<AgentMethods[M]["result"]>(method, requestParams).catch(reason => {
        if (subscribed.get(sessionId) === entry) subscribed.delete(sessionId)
        throw reason
      })
    }
    return client.call<AgentMethods[M]["result"]>(method, requestParams)
  }
  // Presence must never reconnect and send an old visit on a replacement channel.
  async function presence(method: "_deskfleet/session/attend" | "_deskfleet/session/leave", sessionId: string): Promise<boolean> {
    if (state.value !== "connected") return false
    const generation = connectionGeneration
    const attending = method === "_deskfleet/session/attend"
    const attempt = attending ? ++attendanceAttempt : undefined
    const current = () => state.value === "connected" && generation === connectionGeneration
      && (!attending || attempt === attendanceAttempt)
    try {
      const controlled = api.control?.(method, { sessionId })
      if (controlled) await controlled
      else {
        await initialize()
        if (!current()) return false
        await client.call(method, { sessionId })
      }
      if (current()) return true
      if (attending && attempt === attendanceAttempt && state.value === "connected") {
        await client.call("_deskfleet/session/leave", { sessionId })
      }
    } catch { /* A closed channel already removed this viewer. */ }
    return false
  }

  const attend = (sessionId: string) => presence("_deskfleet/session/attend", sessionId)
  async function leave(sessionId: string): Promise<void> { await presence("_deskfleet/session/leave", sessionId) }

  return {
    state, call, unsubscribe, offlineHistory, sessionPresence, attend, leave, git,
    get generation() { return connectionGeneration },
    get historyRestore() { return client.historyRestore },
    get historyRanges() { return client.historyRanges },
    subscribed: (id: string) => subscribed.get(id)?.mode === "full",
    historyStream,
    close() { clearGitSubscriptions(); historyStream.close(); client.close() },
  }
}
