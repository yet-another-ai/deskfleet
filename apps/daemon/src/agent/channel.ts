import { randomUUID } from "node:crypto"
import { promisify } from "node:util"
import { gzip } from "node:zlib"
import type { AgentLiveUpdate } from "@deskfleet/protocol/agent-live"
import { historyContentPage } from "@deskfleet/protocol/agent-history-content"
import {
  AGENT_CHUNK_BYTES, AGENT_MESSAGE_BYTES, compactConversationSnapshot,
  type AgentActor, type AgentEvent, type AgentMethod, type AgentPermission, type AgentPreview, type AgentSnapshot,
} from "@deskfleet/protocol/agent"
import { parseSuperFeedbackUnsubscribe, type SuperFeedbackPush, type SuperFeedbackSubscribeResult } from "@deskfleet/protocol/super-agent-feedback"
import { errorMessage } from "./store.ts"

export type SuperHandler = (method: string, params: unknown, actor: AgentActor) => Promise<unknown>
export type SuperFeedbackSubscribeHandler = (
  params: unknown,
  actor: AgentActor,
  push: (event: SuperFeedbackPush) => void,
) => Promise<{ initial: SuperFeedbackSubscribeResult; unsubscribe: () => void }>
export interface AgentChannelSessions {
  superAgent?: SuperHandler
  superAgentFeedback?: SuperFeedbackSubscribeHandler
  readonly journal: { readonly identity: unknown }
  sessionDirectory?(sessionId: string): Promise<string>
  sessionAttachmentDirectory?(sessionId: string): Promise<string>
  fileGrant?(userId: string, path: string): string
  draftAttachmentDirectory?(draftId: string): Promise<string>
  handle(method: AgentMethod, params: unknown, actor: AgentActor): Promise<unknown>
  onEvent(listener: (event: AgentEvent) => void): () => void
  onPreview?(listener: (preview: AgentPreview) => void): () => void
  preview?(sessionId: string): AgentPreview | undefined
  onLive?(listener: (update: AgentLiveUpdate) => void): () => void
  live?(sessionId: string): AgentLiveUpdate | undefined
  watchGit?(sessionId: string, actor: AgentActor, listener: (error?: string) => void): Promise<() => void>
  attend?(sessionId: string, connectionId: string, actor: AgentActor): Promise<void>
  leave?(sessionId: string, connectionId: string): void
  leaveAll?(connectionId: string): void
  subscribed?(sessionId: string, connectionId: string): void
  unsubscribed?(sessionId: string, connectionId: string): void
  onPresence?(listener: (update: { sessionId: string; userIds: string[] }) => void): () => void
  presence?(): { sessionId: string; userIds: string[] }[]
}

type RpcId = string | number | null
type JsonObject = Record<string, unknown>
interface Subscription { ready: boolean; compact: boolean; transcript: boolean; events: { event: AgentEvent; bytes: number }[] }
interface PermissionCall { sessionId: string; permissionId: string; resolved: boolean }
interface GitSubscription { stop?: () => void }

const METHODS = new Set<AgentMethod>([
  "_deskfleet/composer/references", "_deskfleet/composer/resolve",
  "_deskfleet/agent/configuration", "_deskfleet/agent/usage",
  "_deskfleet/session-defaults/get", "_deskfleet/session-defaults/set", "_deskfleet/session-defaults/coordinator-options",
  "_deskfleet/session/configuration", "_deskfleet/session/configure", "_deskfleet/session/switch-agent",
  "_deskfleet/session/list", "_deskfleet/session/create", "_deskfleet/session/fork", "_deskfleet/session/subscribe", "_deskfleet/session/unsubscribe", "_deskfleet/session/history",
  "_deskfleet/session/verify-history", "_deskfleet/session/read", "_deskfleet/session/unread",
  "_deskfleet/input/submit", "_deskfleet/input/steer", "_deskfleet/input/withdraw", "_deskfleet/input/retry",
  "_deskfleet/turn/cancel", "_deskfleet/permission/respond", "_deskfleet/session/resume", "_deskfleet/session/stop",
  "_deskfleet/elicitation/respond",
  "_deskfleet/session/archive", "_deskfleet/session/restore", "_deskfleet/session/rename", "_deskfleet/session/yolo", "_deskfleet/session/delete", "_deskfleet/command/get",
  "_deskfleet/git/branches", "_deskfleet/git/prepare", "_deskfleet/git/status", "_deskfleet/git/diff",
  "_deskfleet/git/stage", "_deskfleet/git/unstage", "_deskfleet/git/commit", "_deskfleet/git/push",
  "_deskfleet/git/fetch", "_deskfleet/git/pull", "_deskfleet/git/discard", "_deskfleet/git/abort",
  "_deskfleet/git/log", "_deskfleet/git/commit-detail", "_deskfleet/git/commit-diff",
  "_deskfleet/git/subscribe", "_deskfleet/git/unsubscribe",
  "_deskfleet/session/attend", "_deskfleet/session/leave",
])
const MAX_PENDING_REQUESTS = 128
const PRIORITY_METHODS = new Set<AgentMethod>([
  "_deskfleet/input/submit", "_deskfleet/input/steer", "_deskfleet/input/withdraw", "_deskfleet/input/retry",
  "_deskfleet/turn/cancel", "_deskfleet/permission/respond", "_deskfleet/elicitation/respond",
])
const MAX_QUEUED_BYTES = AGENT_MESSAGE_BYTES * 2
const gzipAsync = promisify(gzip)

function object(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}
function rpcId(value: unknown): value is RpcId {
  return value === null || typeof value === "string" || typeof value === "number" && Number.isFinite(value)
}

async function encodeResult(json: string, size: number, compress: boolean): Promise<string> {
  if (!compress || size < 4096) return json
  const gzip = await gzipAsync(Buffer.from(json), { level: 4 })
  const encoded = JSON.stringify({ encoding: "gzip", data: gzip.toString("base64") })
  return encoded.length < size ? encoded : json
}

/** A viewer attachment. Session processes and pending approvals belong to the service. */
export class AgentChannel {
  readonly #sessions: AgentChannelSessions
  readonly #actor: AgentActor
  readonly #send: (bytes: Uint8Array) => Promise<void>
  readonly #onFailure: (error: unknown) => void
  readonly #chunkBytes: number
  readonly #connectionId = randomUUID()
  readonly #unsubscribe: () => void
  readonly #unsubscribePreview: (() => void) | undefined
  readonly #unsubscribeLive: (() => void) | undefined
  readonly #unsubscribePresence: (() => void) | undefined
  readonly #subscriptions = new Map<string, Subscription>()
  readonly #gitSubscriptions = new Map<string, GitSubscription>()
  readonly #feedbackSubscriptions = new Map<string, { stop?: () => void }>()
  readonly #permissionCalls = new Map<string, PermissionCall>()
  readonly #requests = new Set<RpcId>()
  readonly #decoder = new TextDecoder("utf-8", { fatal: true })
  #fragments: Uint8Array[] = []
  #fragmentBytes = 0
  #requestBytes = 0
  #current: Uint8Array | undefined
  #priority: Uint8Array[] = []
  #outgoing: Uint8Array[] = []
  #previews: { sessionId: string; bytes: Uint8Array }[] = []
  #history: Uint8Array[] = []
  #queuedBytes = 0
  #writeScheduled: ReturnType<typeof setImmediate> | undefined
  #writing = false
  #initialized = false
  #closed = false
  #nextPermission = 0

  constructor(sessions: AgentChannelSessions, actor: AgentActor, send: (bytes: Uint8Array) => Promise<void>,
    onFailure: (error: unknown) => void, chunkBytes = AGENT_CHUNK_BYTES) {
    this.#sessions = sessions
    this.#actor = actor
    this.#send = send
    this.#onFailure = onFailure
    this.#chunkBytes = chunkBytes
    this.#unsubscribe = sessions.onEvent(event => this.#event(event))
    this.#unsubscribePreview = sessions.onPreview?.(preview => {
      const subscription = this.#subscriptions.get(preview.sessionId)
      if (subscription?.ready && subscription.transcript) this.#preview(preview)
    })
    this.#unsubscribeLive = sessions.onLive?.(update => {
      const subscription = this.#subscriptions.get(update.sessionId)
      if (subscription?.ready && subscription.transcript) this.#queue({ jsonrpc: "2.0", method: "_deskfleet/session/live", params: update })
    })
    this.#unsubscribePresence = sessions.onPresence?.(update => {
      if (this.#closed || !this.#initialized) return
      this.#queue({ jsonrpc: "2.0", method: "_deskfleet/session/presence", params: update })
    })
  }

  receive(data: Uint8Array, isString = false): void {
    if (this.#closed) return
    if (isString) { this.#fail(new Error("ACP DataChannel requires binary NDJSON chunks")); return }
    let start = 0
    for (let end = 0; end <= data.byteLength; end++) {
      if (end !== data.byteLength && data[end] !== 10) continue
      const fragment = data.subarray(start, end)
      if (this.#fragmentBytes + fragment.byteLength > AGENT_MESSAGE_BYTES) {
        this.#fail(new Error("ACP message exceeds its byte limit")); return
      }
      if (fragment.byteLength) this.#fragments.push(fragment.slice())
      this.#fragmentBytes += fragment.byteLength
      if (end < data.byteLength) {
        const line = Buffer.concat(this.#fragments, this.#fragmentBytes)
        this.#fragments = []
        this.#fragmentBytes = 0
        this.#line(line)
        if (this.#closed) return
      }
      start = end + 1
    }
  }

  close(): void {
    if (this.#closed) return
    this.#closed = true
    clearImmediate(this.#writeScheduled)
    this.#writeScheduled = undefined
    this.#sessions.leaveAll?.(this.#connectionId)
    this.#unsubscribe()
    this.#unsubscribePreview?.()
    this.#unsubscribeLive?.()
    this.#unsubscribePresence?.()
    for (const subscription of this.#gitSubscriptions.values()) subscription.stop?.()
    this.#gitSubscriptions.clear()
    for (const subscription of this.#feedbackSubscriptions.values()) subscription.stop?.()
    this.#feedbackSubscriptions.clear()
    this.#subscriptions.clear()
    this.#permissionCalls.clear()
    this.#requests.clear()
    this.#fragments = []
    this.#fragmentBytes = 0
    this.#current = undefined
    this.#priority = []
    this.#outgoing = []
    this.#previews = []
    this.#history = []
    this.#queuedBytes = 0
  }

  #line(line: Uint8Array): void {
    let message: unknown
    try {
      const text = this.#decoder.decode(line).trim()
      if (!text) return
      message = JSON.parse(text)
    } catch {
      this.#error(null, -32700, "Invalid JSON")
      return
    }
    if (!object(message) || message.jsonrpc !== "2.0") {
      this.#error(null, -32600, "Invalid JSON-RPC message"); return
    }
    if (!("method" in message)) {
      const hasResult = Object.hasOwn(message, "result")
      const hasError = Object.hasOwn(message, "error")
      if (!rpcId(message.id) || hasResult === hasError || hasError &&
        (!object(message.error) || !Number.isInteger(message.error.code) || typeof message.error.message !== "string")) {
        this.#fail(new Error("Invalid JSON-RPC response")); return
      }
      this.#permissionResponse(message)
      return
    }
    const hasId = Object.hasOwn(message, "id")
    if (typeof message.method !== "string" || hasId && !rpcId(message.id)) {
      this.#error(null, -32600, "Invalid JSON-RPC request"); return
    }
    if (!hasId) {
      // Viewer RPC cancellation does not cancel a shared Session operation.
      return
    }
    const id = message.id as RpcId
    if (this.#requests.has(id)) { this.#error(id, -32600, "Request ID is already pending"); return }
    if (this.#requests.size >= MAX_PENDING_REQUESTS || this.#requestBytes + line.byteLength > AGENT_MESSAGE_BYTES) {
      this.#fail(new Error("Too much pending ACP input")); return
    }
    this.#requests.add(id)
    this.#requestBytes += line.byteLength
    // Keep receiving permission responses/cancellation while any request awaits.
    void this.#request(id, message.method, message.params).finally(() => {
      this.#requests.delete(id)
      this.#requestBytes -= line.byteLength
    })
  }

  async #request(id: RpcId, method: string, params: unknown): Promise<void> {
    let subscribing: { sessionId: string; subscription: Subscription } | undefined
    try {
      if (method === "initialize") {
        if (this.#initialized) { this.#error(id, -32600, "ACP is already initialized"); return }
        if (!object(params) || !Number.isInteger(params.protocolVersion)) {
          this.#error(id, -32602, "Invalid initialize parameters"); return
        }
        this.#initialized = true
        this.#queue({ jsonrpc: "2.0", id, result: {
          protocolVersion: 1,
          agentInfo: { name: "deskfleet", title: "DeskFleet", version: "0.39.4" },
          agentCapabilities: { _meta: { deskfleet: { sessions: true, historyRestore: true, historyRanges: true, maxMessageBytes: AGENT_MESSAGE_BYTES } } },
          _meta: { deskfleet: { identity: this.#sessions.journal.identity } },
        } })
        for (const update of this.#sessions.presence?.() ?? []) {
          this.#queue({ jsonrpc: "2.0", method: "_deskfleet/session/presence", params: update })
        }
        return
      }
      if (!this.#initialized) { this.#error(id, -32002, "Initialize ACP before using Sessions"); return }
      if (this.#sessions.superAgentFeedback && method === "_deskfleet/super-agent/feedbackSubscribe") {
        if (this.#feedbackSubscriptions.size >= MAX_PENDING_REQUESTS) throw new Error("Too many feedback subscriptions")
        const buffered: SuperFeedbackPush[] = []
        let ready = false
        let subId: string | undefined
        const subscription = await this.#sessions.superAgentFeedback(params, this.#actor, push => {
          if (this.#closed) return
          if (!ready) { buffered.push(push); return }
          if (subId && !this.#feedbackSubscriptions.has(subId)) return
          this.#queue({ jsonrpc: "2.0", method: "_deskfleet/super-agent/feedback", params: push })
        })
        subId = subscription.initial.subscriptionId
        if (this.#closed) { subscription.unsubscribe(); return }
        this.#feedbackSubscriptions.set(subId, { stop: subscription.unsubscribe })
        this.#queue({ jsonrpc: "2.0", id, result: subscription.initial })
        ready = true
        for (const push of buffered) {
          if (this.#closed || !this.#feedbackSubscriptions.has(subId)) break
          this.#queue({ jsonrpc: "2.0", method: "_deskfleet/super-agent/feedback", params: push })
        }
        return
      }
      if (this.#sessions.superAgentFeedback && method === "_deskfleet/super-agent/feedbackUnsubscribe") {
        const { subscriptionId } = parseSuperFeedbackUnsubscribe(params)
        const existing = this.#feedbackSubscriptions.get(subscriptionId)
        if (existing) {
          this.#feedbackSubscriptions.delete(subscriptionId)
          existing.stop?.()
        }
        if (!this.#closed) this.#queue({ jsonrpc: "2.0", id, result: null })
        return
      }
      if (this.#sessions.superAgent && ["snapshot", "summary", "markRead", "send", "stop", "correct", "linkMessage", "createTicket", "settings", "history", "archiveTicket", "archiveFollowUpRun", "followUpAuth", "followUpSources", "followUpUpdateSource", "followUpRuns", "feedbackProcess"].some(name => method === `_deskfleet/super-agent/${name}`)) {
        const result = await this.#sessions.superAgent(method, params, this.#actor)
        if (!this.#closed) this.#queue({ jsonrpc: "2.0", id, result })
        return
      }
      if (!METHODS.has(method as AgentMethod)) { this.#error(id, -32601, "Method not found"); return }
      if (method === "_deskfleet/git/subscribe" || method === "_deskfleet/git/unsubscribe") {
        await this.#gitSubscription(method, params)
        this.#queue({ jsonrpc: "2.0", id, result: null })
        return
      }
      if (method === "_deskfleet/session/attend" || method === "_deskfleet/session/leave") {
        await this.#attendance(method, params)
        this.#queue({ jsonrpc: "2.0", id, result: null })
        return
      }
      if (method === "_deskfleet/session/unsubscribe") {
        this.#unsubscribeSession(params)
        this.#queue({ jsonrpc: "2.0", id, result: null })
        return
      }
      if (method === "_deskfleet/session/subscribe" && object(params) && typeof params.sessionId === "string") {
        const existing = this.#subscriptions.get(params.sessionId)
        if (existing && !existing.ready) throw new Error("Session subscription is already pending")
        const subscription: Subscription = { ready: false, compact: params.compact === true, transcript: true, events: [] }
        this.#subscriptions.set(params.sessionId, subscription)
        subscribing = { sessionId: params.sessionId, subscription }
        // This channel can now carry a pending question to a client, which is
        // what lets the credential broker hold a prompt open.
        this.#sessions.subscribed?.(params.sessionId, this.#connectionId)
      }
      const pageBytes = method === "_deskfleet/session/history" && object(params) ? params.pageBytes : undefined
      if (pageBytes !== undefined && (typeof pageBytes !== "number" || !Number.isSafeInteger(pageBytes) || pageBytes <= 0)) {
        throw new Error("Invalid history page byte limit")
      }
      let result = await this.#sessions.handle(method as AgentMethod, params, this.#actor)
      if (this.#closed) return
      // Keep full-snapshot mutations consistent with this viewer's subscription.
      if (object(result) && object(result.session) && typeof result.session.id === "string"
        && result.compact !== true && this.#subscriptions.get(result.session.id)?.compact && Array.isArray(result.inputs) && Array.isArray(result.runs)) {
        result = compactConversationSnapshot(result as unknown as AgentSnapshot)
      }
      const compress = object(params) && params.responseEncoding === "gzip"
      if (method === "_deskfleet/session/history" && Array.isArray(result)) {
        const index = object(params) ? params.contentPage : undefined
        if (index !== undefined && (typeof index !== "number" || !Number.isSafeInteger(index) || index < 0
          || index > 0 && result.length > 1)) throw new Error("Invalid history content page")
        await this.#queueHistory(id, result, compress, pageBytes, index, object(params) && params.tail === true)
        return
      }
      if (subscribing && compress) {
        // Keep the subscription pending while gzip runs. Events committed in
        // that interval still have to follow their snapshot on the wire.
        const json = JSON.stringify(result)
        const size = Buffer.byteLength(json)
        if (size > AGENT_MESSAGE_BYTES) throw new Error("Conversation snapshot exceeds the Agent message size limit")
        const encoded = await encodeResult(json, size, true)
        this.#queueBytes(Buffer.from(`{"jsonrpc":"2.0","id":${JSON.stringify(id)},"result":${encoded}}\n`))
      } else if (PRIORITY_METHODS.has(method as AgentMethod)) {
        this.#queuePriority({ jsonrpc: "2.0", id, result })
      } else this.#queue({ jsonrpc: "2.0", id, result })
      if (this.#closed) return
      if (subscribing && this.#subscriptions.get(subscribing.sessionId) === subscribing.subscription) {
        const { subscription } = subscribing
        const permissionChanges = new Map<string, AgentPermission["state"]>()
        for (const { event } of subscription.events) {
          if (event.kind === "permission") {
            const permission = event.payload as AgentPermission
            permissionChanges.set(permission.id, permission.state)
          }
        }
        // The service authorized the subscription. Publish its response before
        // events captured while its consistent snapshot was being read.
        for (const { event, bytes } of subscription.events) {
          this.#queuedBytes -= bytes
          if (subscription.transcript || event.kind !== "acp") this.#forward(event)
          if (this.#closed) return
        }
        subscription.events = []
        const snapshot = result as AgentSnapshot
        if (subscription.transcript) {
          // Every authorized attachment gets an authoritative identity snapshot,
          // including absence after stop/sign-out. Queue it before enabling live
          // forwarding so a later auth update cannot be overwritten by this clear.
          const live: AgentLiveUpdate = this.#sessions.live?.(subscribing.sessionId) ?? {
            sessionId: subscribing.sessionId, kind: "auth", auth: null,
            runGeneration: Math.max(0, ...snapshot.runs.map(run => run.generation)),
          }
          this.#queue({ jsonrpc: "2.0", method: "_deskfleet/session/live", params: live })
        }
        subscription.ready = true
        if (subscription.transcript) {
          const preview = this.#sessions.preview?.(subscribing.sessionId)
          if (preview) this.#preview(preview)
        }
        for (const permission of snapshot.permissions) {
          if ((permissionChanges.get(permission.id) ?? permission.state) === "pending") this.#permission(permission)
        }
      }
    } catch (error) {
      if (subscribing && this.#subscriptions.get(subscribing.sessionId) === subscribing.subscription) {
        this.#subscriptions.delete(subscribing.sessionId)
        // A subscription that never came up cannot deliver a question.
        this.#sessions.unsubscribed?.(subscribing.sessionId, this.#connectionId)
        for (const item of subscribing.subscription.events) this.#queuedBytes -= item.bytes
      }
      const errorCode = error && typeof error === "object" && "code" in error && typeof error.code === "string" ? error.code : undefined
      this.#error(id, -32000, errorMessage(error), errorCode === "active_session_limit" ? { code: errorCode } : undefined, PRIORITY_METHODS.has(method as AgentMethod))
    }
  }

  #unsubscribeSession(params: unknown): void {
    if (!object(params) || typeof params.sessionId !== "string" || !params.sessionId) throw new Error("Missing Session ID")
    const mode = params.mode
    if (mode !== undefined && mode !== "all" && mode !== "transcript") throw new Error("Invalid unsubscribe mode")
    const sessionId = params.sessionId
    const subscription = this.#subscriptions.get(sessionId)
    if (!subscription) return
    if (mode === "transcript") {
      subscription.transcript = false
      this.#dropQueuedPreviews(sessionId)
      if (subscription.events.length) {
        const kept: Subscription["events"] = []
        for (const item of subscription.events) {
          if (item.event.kind === "acp") this.#queuedBytes = Math.max(0, this.#queuedBytes - item.bytes)
          else kept.push(item)
        }
        subscription.events = kept
      }
      return
    }
    this.#subscriptions.delete(sessionId)
    this.#dropQueuedPreviews(sessionId)
    for (const item of subscription.events) this.#queuedBytes = Math.max(0, this.#queuedBytes - item.bytes)
    subscription.events = []
    for (const [callId, call] of this.#permissionCalls) {
      if (call.sessionId !== sessionId) continue
      this.#permissionCalls.delete(callId)
      if (!call.resolved) this.#queuePriority({ jsonrpc: "2.0", method: "$/cancel_request", params: { requestId: callId } })
    }
    this.#sessions.unsubscribed?.(sessionId, this.#connectionId)
  }

  async #attendance(method: string, params: unknown): Promise<void> {
    if (!object(params) || typeof params.sessionId !== "string" || !params.sessionId) throw new Error("Missing Session ID")
    const sessionId = params.sessionId
    if (method === "_deskfleet/session/leave") {
      this.#sessions.leave?.(sessionId, this.#connectionId)
      return
    }
    if (!this.#sessions.attend) throw new Error("Session presence is unavailable")
    await this.#sessions.attend(sessionId, this.#connectionId, this.#actor)
  }

  async #gitSubscription(method: string, params: unknown): Promise<void> {
    if (!object(params) || typeof params.subscriptionId !== "string" || !params.subscriptionId || params.subscriptionId.length > 128) {
      throw new Error("Invalid Git subscription ID")
    }
    const subscriptionId = params.subscriptionId
    if (method === "_deskfleet/git/unsubscribe") {
      this.#gitSubscriptions.get(subscriptionId)?.stop?.()
      this.#gitSubscriptions.delete(subscriptionId)
      return
    }
    if (typeof params.sessionId !== "string" || !params.sessionId) throw new Error("Missing Session ID")
    if (!this.#sessions.watchGit) throw new Error("Git observation is unavailable")
    if (this.#gitSubscriptions.has(subscriptionId)) throw new Error("Git subscription ID is already in use")
    if (this.#gitSubscriptions.size >= MAX_PENDING_REQUESTS) throw new Error("Too many Git subscriptions")
    const sessionId = params.sessionId
    const subscription: GitSubscription = {}
    this.#gitSubscriptions.set(subscriptionId, subscription)
    try {
      const stop = await this.#sessions.watchGit(sessionId, this.#actor, error => {
        if (this.#closed || this.#gitSubscriptions.get(subscriptionId) !== subscription) return
        this.#queue({ jsonrpc: "2.0", method: "_deskfleet/git/changed", params: { sessionId, subscriptionId, ...(error ? { error } : {}) } })
      })
      // The viewer can hide the panel or disconnect while directory watches attach.
      if (this.#closed || this.#gitSubscriptions.get(subscriptionId) !== subscription) stop()
      else subscription.stop = stop
    } catch (error) {
      if (this.#gitSubscriptions.get(subscriptionId) === subscription) this.#gitSubscriptions.delete(subscriptionId)
      throw error
    }
  }

  #event(event: AgentEvent): void {
    if (this.#closed) return
    const subscription = this.#subscriptions.get(event.sessionId)
    if (!subscription) return
    if (!subscription.transcript && event.kind === "acp") return
    if (subscription.ready) { this.#forward(event); return }
    const bytes = Buffer.byteLength(JSON.stringify(event))
    if (this.#queuedBytes + bytes > MAX_QUEUED_BYTES) { this.#fail(new Error("ACP viewer cannot keep up")); return }
    this.#queuedBytes += bytes
    subscription.events.push({ event, bytes })
  }

  #forward(event: AgentEvent): void {
    // Live control payloads must reach the snapshot reducer intact. Only
    // immutable transcript bodies can be projected before delivery.
    const display = this.#subscriptions.get(event.sessionId)?.compact && event.kind === "acp" ? historyContentPage(event) : event
    this.#queue({ jsonrpc: "2.0", method: "_deskfleet/session/event", params: display })
    if (event.kind !== "permission") return
    const permission = event.payload as AgentPermission
    if (permission.state === "pending") { this.#permission(permission); return }
    for (const [id, call] of this.#permissionCalls) {
      if (call.sessionId !== permission.sessionId || call.permissionId !== permission.id || call.resolved) continue
      call.resolved = true
      this.#queuePriority({ jsonrpc: "2.0", method: "$/cancel_request", params: { requestId: id } })
    }
  }

  #preview(preview: AgentPreview): void {
    // A reconnect can replay five seconds of text. Keep each notification
    // bounded like an ordinary event instead of encoding the whole tail once.
    for (const [index, event] of preview.events.entries()) {
      this.#queuePreview(preview.sessionId, { jsonrpc: "2.0", method: "_deskfleet/session/preview", params: {
        ...preview, offset: preview.offset + index, events: [event],
      } })
      if (this.#closed) return
    }
  }

  #permission(permission: AgentPermission): void {
    if (this.#closed) return
    for (const call of this.#permissionCalls.values()) {
      if (call.sessionId === permission.sessionId && call.permissionId === permission.id) return
    }
    if (this.#permissionCalls.size >= MAX_PENDING_REQUESTS) { this.#fail(new Error("Too many unanswered ACP permission requests")); return }
    const id = `permission-${++this.#nextPermission}`
    this.#permissionCalls.set(id, { sessionId: permission.sessionId, permissionId: permission.id, resolved: false })
    this.#queuePriority({ jsonrpc: "2.0", id, method: "session/request_permission", params: {
      ...permission.request,
      sessionId: permission.sessionId,
      _meta: { ...permission.request._meta, deskfleet: { permissionId: permission.id } },
    } })
  }

  #permissionResponse(message: JsonObject): void {
    if (typeof message.id !== "string") return
    const call = this.#permissionCalls.get(message.id)
    if (!call) return
    this.#permissionCalls.delete(message.id)
    if ("error" in message || !object(message.result) || !object(message.result.outcome)) return
    const { outcome } = message.result
    if (outcome.outcome !== "selected" || typeof outcome.optionId !== "string") return
    const meta = message.result._meta
    const deskfleet = object(meta) ? meta.deskfleet : undefined
    const operationId = object(deskfleet) && typeof deskfleet.operationId === "string" ? deskfleet.operationId : randomUUID()
    void this.#sessions.handle("_deskfleet/permission/respond", {
      sessionId: call.sessionId, permissionId: call.permissionId, operationId, optionId: outcome.optionId,
    }, this.#actor).then(result => {
      this.#queuePriority({ jsonrpc: "2.0", method: "_deskfleet/permission/receipt", params: { operationId, permissionId: call.permissionId, result } })
    }, error => {
      this.#queuePriority({ jsonrpc: "2.0", method: "_deskfleet/permission/receipt", params: { operationId, permissionId: call.permissionId, error: errorMessage(error) } })
    })
  }

  #error(id: RpcId, code: number, message: string, data?: Record<string, unknown>, priority = false): void {
    const payload = { jsonrpc: "2.0", id, error: { code, message, ...(data ? { data } : {}) } }
    if (priority) this.#queuePriority(payload)
    else this.#queue(payload)
  }

  async #queueHistory(id: RpcId, events: AgentEvent[], compress: boolean, pageBytes = AGENT_MESSAGE_BYTES + 1, contentPage?: number, tail = false): Promise<void> {
    const prefix = `{"jsonrpc":"2.0","id":${JSON.stringify(id)},"result":`
    const suffix = "}\n"
    const overhead = Buffer.byteLength(prefix) + suffix.length
    const limit = AGENT_MESSAGE_BYTES + 1 - overhead
    const encoded: string[] = []
    let size = 2 // Array brackets
    for (const event of tail ? events.toReversed() : events) {
      const item = JSON.stringify(contentPage === undefined ? event : historyContentPage(event, contentPage))
      const nextSize = size + Buffer.byteLength(item) + (encoded.length ? 1 : 0)
      // The soft target includes the uncompressed NDJSON envelope. A single
      // larger event must still advance the cursor, up to the hard wire cap.
      if (encoded.length && (nextSize > limit || nextSize + overhead > pageBytes)) break
      if (nextSize > limit) {
        throw new Error(`Conversation event ${event.seq} exceeds the Agent message size limit. Ask the machine owner to inspect the Session journal.`)
      }
      size = nextSize
      encoded.push(item)
    }
    // Reply in sequence order even when the byte budget cuts the prefix.
    if (tail) encoded.reverse()
    const json = await encodeResult(`[${encoded.join(",")}]`, size, compress)
    this.#queueBytes(Buffer.from(prefix + json + suffix), this.#history)
  }

  #queue(message: JsonObject): void {
    if (this.#closed) return
    this.#queueBytes(Buffer.from(JSON.stringify(message) + "\n"))
  }

  #queuePriority(message: JsonObject): void {
    if (this.#closed) return
    this.#queueBytes(Buffer.from(JSON.stringify(message) + "\n"), this.#priority)
  }

  #queuePreview(sessionId: string, message: JsonObject): void {
    if (this.#closed) return
    const bytes = Buffer.from(JSON.stringify(message) + "\n")
    if (bytes.byteLength > AGENT_MESSAGE_BYTES + 1 || this.#queuedBytes + bytes.byteLength > MAX_QUEUED_BYTES) {
      this.#fail(new Error("ACP viewer exceeded its output byte limit")); return
    }
    this.#queuedBytes += bytes.byteLength
    this.#previews.push({ sessionId, bytes })
    this.#scheduleWrite()
  }

  #dropQueuedPreviews(sessionId: string): void {
    if (!this.#previews.length) return
    const kept: { sessionId: string; bytes: Uint8Array }[] = []
    for (const item of this.#previews) {
      if (item.sessionId === sessionId) this.#queuedBytes = Math.max(0, this.#queuedBytes - item.bytes.byteLength)
      else kept.push(item)
    }
    this.#previews = kept
  }

  #queueBytes(bytes: Uint8Array, queue = this.#outgoing): void {
    if (this.#closed) return
    if (bytes.byteLength > AGENT_MESSAGE_BYTES + 1 || this.#queuedBytes + bytes.byteLength > MAX_QUEUED_BYTES) {
      this.#fail(new Error("ACP viewer exceeded its output byte limit")); return
    }
    this.#queuedBytes += bytes.byteLength
    queue.push(bytes)
    this.#scheduleWrite()
  }

  #scheduleWrite(): void {
    if (!this.#writing && !this.#writeScheduled) {
      // Collect the current burst without adding a timer to interactive replies.
      this.#writeScheduled = setImmediate(() => {
        this.#writeScheduled = undefined
        void this.#write()
      })
    }
  }

  #chunk(): Uint8Array {
    const parts: Uint8Array[] = []
    let bytes = 0
    while (bytes < this.#chunkBytes) {
      if (!this.#current) {
        this.#current = this.#priority.shift()
          ?? this.#outgoing.shift()
          ?? this.#previews.shift()?.bytes
          ?? (bytes === 0 ? this.#history.shift() : undefined)
        if (!this.#current) break
      }
      const size = Math.min(this.#current.byteLength, this.#chunkBytes - bytes)
      parts.push(this.#current.subarray(0, size))
      bytes += size
      if (size === this.#current.byteLength) this.#current = undefined
      else this.#current = this.#current.subarray(size)
    }
    return parts.length === 1 ? parts[0]! : Buffer.concat(parts, bytes)
  }

  async #write(): Promise<void> {
    this.#writing = true
    try {
      while (!this.#closed && (this.#current || this.#priority.length || this.#outgoing.length || this.#previews.length || this.#history.length)) {
        // Each transport waits for capacity and releases the write on close.
        const chunk = this.#chunk()
        await this.#send(chunk)
        this.#queuedBytes = Math.max(0, this.#queuedBytes - chunk.byteLength)
      }
    } catch (error) { this.#fail(error) }
    finally { this.#writing = false }
  }

  #fail(error: unknown): void {
    if (this.#closed) return
    this.close()
    this.#onFailure(error)
  }
}
