import { createDesktopStreamPool, type DesktopStreamPool, type NativePeer, type PeerConfig } from "@deskfleet/native"
import { timingSafeEqual } from "node:crypto"
import { isDeepStrictEqual } from "node:util"
import { AgentChannel, type AgentChannelSessions } from "../agent/channel.ts"
import { AGENT_CHANNEL, type AgentActor, type AgentMethod } from "@deskfleet/protocol/agent"
import type { ControlPeers } from "../control/server.ts"
import { desktopErrorEvent, desktopStartupCleanupFailure, desktopStartupFailure, type ActiveDesktopController, type DesktopStart, type IceCandidate } from "@deskfleet/protocol/control"
import type { LocalPeerGrant, MachineCredentials, PeerAuthorization, PeerOffer, PeerSignal } from "@deskfleet/protocol/central"
import { TerminalChannel } from "../terminals/channel.ts"
import { TERMINAL_CHANNEL } from "@deskfleet/protocol/terminal"
import { DESKTOP_ERROR_DRAIN_TIMEOUT_MS, DesktopInputChannel } from "../desktop/input.ts"
import { DesktopPreviews, type PreviewPermissions } from "../desktop/preview.ts"
import { acceptDesktopInput, answerDesktopInput } from "@deskfleet/protocol/desktop-input"
import type { TerminalSessions } from "../terminals/terminals.ts"
import { FilesChannel, fileAction } from "../files/channel.ts"
import { FILES_CHANNEL } from "@deskfleet/protocol/files"
import { FilesService } from "../files/service.ts"
import { AuthorizedMux } from "./authorized-mux.ts"
import { PeerAdmission } from "./admission.ts"
import { MUX_FRAME_BYTES, MUX_HEADER_BYTES, MUX_PREVIEW_STOPPED, type MuxPurpose } from "@deskfleet/protocol/mux"

const DAY_MS = 86_400_000
const AGENT_READ = new Set<AgentMethod>([
  "_deskfleet/session/list", "_deskfleet/session/subscribe", "_deskfleet/session/history", "_deskfleet/session/verify-history", "_deskfleet/command/get",
  "_deskfleet/session/read", "_deskfleet/session/unread",
  "_deskfleet/session/configuration", "_deskfleet/agent/configuration", "_deskfleet/agent/usage",
  "_deskfleet/session-defaults/get", "_deskfleet/session-defaults/coordinator-options",
])
const AGENT_EXECUTE = new Set<AgentMethod>([
  "_deskfleet/git/prepare",
  "_deskfleet/composer/references", "_deskfleet/composer/resolve",
  "_deskfleet/input/submit", "_deskfleet/input/steer", "_deskfleet/input/withdraw", "_deskfleet/input/retry",
  "_deskfleet/turn/cancel", "_deskfleet/permission/respond", "_deskfleet/session/resume", "_deskfleet/session/stop", "_deskfleet/session/yolo",
  "_deskfleet/elicitation/respond",
  "_deskfleet/session-defaults/set",
])

interface AuthorizedChannels {
  terminal?: TerminalChannel
  agent?: AgentChannel
  files?: FilesChannel
}

interface RegistrationDesktopStreams {
  scope: string
  pool?: DesktopStreamPool
  previews?: DesktopPreviews
}

interface AuthorizedPeer extends AuthorizedChannels {
  release(): void
  authorization: PeerAuthorization
  native?: Promise<NativePeer>
  timer: ReturnType<typeof setTimeout>
  portConsentTimer?: ReturnType<typeof setTimeout>
  fileConsentTimer?: ReturnType<typeof setTimeout>
  remoteSdp?: string
  localSdp?: string
  mux?: AuthorizedMux
  input?: DesktopInputChannel
  audioOffered?: boolean
  desktopStart?: "starting" | "started"
  emulatorId?: string
  desktopViewer?: boolean
  desktopStreams?: RegistrationDesktopStreams
  drainingTerminalError?: boolean
  terminalErrorTimer?: ReturnType<typeof setTimeout>
  local?: {
    token?: string
    claimBy: number
    owner?: object
    close?: (error?: string) => void
  }
}

export interface LocalPeerSink {
  send(data: Buffer, isString: boolean): Promise<void>
  close(error?: string): void
}

/** Truncate to a UTF-8 byte budget without splitting a multibyte code point. */
function truncateUtf8(text: string, maxBytes: number): string {
  const bytes = Buffer.from(text)
  if (bytes.length <= maxBytes) return text
  let end = maxBytes
  while ((bytes[end]! & 0xc0) === 0x80) end--
  return bytes.subarray(0, end).toString("utf8")
}

/** Resolve the empty mid emitted by native WebRTC from the authenticated SDP. */
export function normalizeCandidate(candidate: IceCandidate, sdp: string): IceCandidate {
  const sections = sdp.split(/\r?\nm=/u).slice(1)
  const mids = sections.map(section => /^a=mid:(.+)$/mu.exec(section)?.[1]?.trim())
  const index = candidate.sdpMlineIndex ?? (candidate.sdpMid ? mids.indexOf(candidate.sdpMid) : sections.length === 1 ? 0 : -1)
  if (index < 0 || index >= sections.length || !mids[index]) throw new Error("ICE candidate does not identify a negotiated media section")
  if (candidate.sdpMid && candidate.sdpMid !== mids[index]) throw new Error("ICE candidate media binding does not match SDP")
  const ufrag = /^a=ice-ufrag:(.+)$/mu.exec(sections[index]!)?.[1]?.trim() ?? /^a=ice-ufrag:(.+)$/mu.exec(sdp.split(/\r?\nm=/u)[0]!)?.[1]?.trim()
  if (candidate.usernameFragment && candidate.usernameFragment !== ufrag) throw new Error("ICE candidate belongs to another negotiation")
  return { ...candidate, sdpMid: mids[index], sdpMlineIndex: index }
}

/** Peer lifetime belongs to its immutable grant, never to a signaling socket. */
export class AuthorizedPeers {
  readonly #admission: PeerAdmission
  readonly #authorizeMcpPorts?: () => Promise<void>
  readonly #authorizeMcpFiles?: (access: "read" | "write", source?: { kind?: string; machineId?: string }) => Promise<void>
  readonly #native: ControlPeers
  readonly #agents: AgentChannelSessions
  readonly #superAgent: AgentChannelSessions["superAgent"]
  readonly #superAgentFeedback: AgentChannelSessions["superAgentFeedback"]
  readonly #terminals: TerminalSessions
  readonly #signal: (peerId: string, event: PeerSignal) => void
  readonly #now: () => number
  readonly #desktopErrorDrainMs: number
  readonly #desktopPermissions?: PreviewPermissions
  readonly #onDesktopViewersChanged?: (active: number) => void
  readonly #onDesktopControllersChanged?: (controllers: ActiveDesktopController[]) => void
  readonly #peers = new Map<string, AuthorizedPeer>()
  readonly #closing = new Map<string, Promise<void>>()
  readonly #used = new Map<string, number>()
  readonly #initiators = new Map<string, (grant?: PeerAuthorization) => Promise<void>>()
  #desktopControllers: ActiveDesktopController[] = []
  #credentials: MachineCredentials | undefined
  #desktopStreams: RegistrationDesktopStreams | undefined
  #activeDesktopViewers = 0
  #identity: { originId: string; machineId: string }

  constructor(options: {
    peers: ControlPeers; agents: AgentChannelSessions; terminals: TerminalSessions
    identity: { originId: string; machineId: string }
    superAgent?: AgentChannelSessions["superAgent"]
    superAgentFeedback?: AgentChannelSessions["superAgentFeedback"]
    signal: (peerId: string, event: PeerSignal) => void; now?: () => number
    desktopErrorDrainMs?: number
    desktopPermissions?: PreviewPermissions
    authorizeMcpPorts?: () => Promise<void>
    authorizeMcpFiles?: (access: "read" | "write", source?: { kind?: string; machineId?: string }) => Promise<void>
    onDesktopViewersChanged?: (active: number) => void
    onDesktopControllersChanged?: (controllers: ActiveDesktopController[]) => void
  }) {
    this.#native = options.peers; this.#agents = options.agents; this.#terminals = options.terminals
    this.#superAgent = options.superAgent
    this.#superAgentFeedback = options.superAgentFeedback
    this.#onDesktopViewersChanged = options.onDesktopViewersChanged
    this.#admission = PeerAdmission.for(options.peers)
    this.#authorizeMcpPorts = options.authorizeMcpPorts
    this.#authorizeMcpFiles = options.authorizeMcpFiles
    this.#identity = options.identity
    this.#signal = (id, event) => {
      if (event.kind === "error") {
        // Native/encoder diagnostics can be arbitrarily long. Keep valid UTF-8
        // within the server's error budget at this common emission boundary.
        event = { ...event, error: truncateUtf8(event.error, 2048) }
      }
      options.signal(id, event)
    }
    this.#now = options.now ?? Date.now
    this.#desktopErrorDrainMs = options.desktopErrorDrainMs ?? DESKTOP_ERROR_DRAIN_TIMEOUT_MS
    this.#desktopPermissions = options.desktopPermissions
    this.#onDesktopControllersChanged = options.onDesktopControllersChanged
  }

  /** Controllers whose desktop stream has started with input forwarding enabled. */
  activeDesktopControllers(): ActiveDesktopController[] {
    return this.#desktopControllers.map(controller => ({ ...controller }))
  }

  #syncDesktopControllers(): void {
    const next = [...this.#peers.values()]
      .filter(peer => peer.authorization.purpose === "desktop" && peer.desktopStart === "started"
        && peer.input?.controlling && !peer.local && !peer.emulatorId)
      .map(peer => ({
        peerId: peer.authorization.peerId,
        teamId: peer.authorization.teamId,
        userId: peer.authorization.actor.userId,
        deviceId: peer.authorization.actor.deviceId,
        expiresAt: peer.authorization.expiresAt,
      }))
    if (isDeepStrictEqual(next, this.#desktopControllers)) return
    this.#desktopControllers = next
    try { this.#onDesktopControllersChanged?.(this.activeDesktopControllers()) }
    catch (error) { console.error("Desktop controller change listener failed", error) }
  }

  /** Non-preview remote desktop viewers currently streaming from this registration. */
  get activeDesktopViewers(): number {
    return this.#activeDesktopViewers
  }

  #markDesktopViewer(owned: AuthorizedPeer, active: boolean): void {
    if ((owned.desktopViewer === true) === active) return
    owned.desktopViewer = active
    this.#activeDesktopViewers += active ? 1 : -1
    this.#onDesktopViewersChanged?.(this.#activeDesktopViewers)
  }

  bind(credentials: MachineCredentials): void {
    const scope = JSON.stringify([credentials.serverId, credentials.teamId, credentials.machineId])
    if (this.#desktopStreams?.scope !== scope) this.#desktopStreams = { scope }
    this.#credentials = credentials
  }

  #validate(grant: PeerAuthorization): void {
    const target = grant.targetMachine, bound = this.#credentials
    const issued = Date.parse(grant.issuedAt), expires = Date.parse(grant.expiresAt)
    if (!bound || grant.serverId !== bound.serverId || grant.teamId !== bound.teamId || target.id !== bound.machineId ||
      target.originId !== this.#identity.originId || target.localMachineId !== this.#identity.machineId) throw new Error("Peer grant targets another machine or authority")
    if (grant.actor.kind !== "user" || !grant.actor.userId || !grant.actor.deviceId) throw new Error("Peer grant requires an authenticated user")
    if (!Number.isFinite(issued) || !Number.isFinite(expires) || expires <= this.#now() || expires <= issued || expires - issued > DAY_MS) {
      throw new Error("Peer authorization is expired or exceeds 24 hours")
    }
    if (!["agent", "terminal", "desktop", "files", "ports", "mux"].includes(grant.purpose)) throw new Error("Unsupported peer purpose")
    if (grant.purpose === "ports" && !grant.actions.includes("ports:forward")) throw new Error("Peer grant does not allow port forwarding")
    if (grant.purpose === "files" && grant.actor.sourceMachine && !grant.actions.includes("files:read")) {
      throw new Error("Peer grant does not allow file access")
    }
  }

  #live(id: string, action?: string): AuthorizedPeer {
    const peer = this.#peers.get(id)
    if (!peer) throw new Error("Unknown authorized peer")
    if (Date.parse(peer.authorization.expiresAt) <= this.#now()) {
      void this.close(id).catch(() => {})
      throw new Error("Peer authorization has expired")
    }
    if (action && !peer.authorization.actions.includes(action)) throw new Error("Peer grant does not allow this operation")
    return peer
  }

  // The host-wide switch can be changed from another process. Recheck it
  // even while an established channel carries no further signaling calls.
  async #checkPortConsent(id: string, owned: AuthorizedPeer): Promise<void> {
    if (!this.#authorizeMcpPorts) throw new Error("MCP port forwarding is unavailable")
    await this.#authorizeMcpPorts()
    this.#live(id, "ports:forward")
    owned.portConsentTimer = setTimeout(() => {
      void this.#checkPortConsent(id, owned).catch(() => {
        if (this.#peers.get(id) !== owned) return
        this.#signal(id, { kind: "error", error: "Remote Agent port forwarding permission was withdrawn" })
        void this.close(id).catch(error => console.error("MCP port cleanup failed", error))
      })
    }, 5_000)
    owned.portConsentTimer.unref()
  }

  async #checkFileConsent(id: string, owned: AuthorizedPeer): Promise<void> {
    if (!this.#authorizeMcpFiles) throw new Error("MCP file transfer is unavailable")
    const sourceMachine = owned.authorization.actor.sourceMachine
    const source = sourceMachine && typeof sourceMachine === "object"
      ? {
        ...(typeof (sourceMachine as { kind?: unknown }).kind === "string"
          ? { kind: (sourceMachine as { kind: string }).kind }
          : {}),
        ...(typeof (sourceMachine as { id?: unknown }).id === "string"
          ? { machineId: (sourceMachine as { id: string }).id }
          : {}),
      }
      : undefined
    await this.#authorizeMcpFiles(
      owned.authorization.actions.includes("files:write") ? "write" : "read",
      source,
    )
    this.#live(id, "files:read")
    owned.fileConsentTimer = setTimeout(() => {
      void this.#checkFileConsent(id, owned).catch(() => {
        if (this.#peers.get(id) !== owned) return
        this.#signal(id, { kind: "error", error: "Remote Agent file access permission was withdrawn" })
        void this.close(id).catch(error => console.error("MCP file cleanup failed", error))
      })
    }, 5_000)
    owned.fileConsentTimer.unref()
  }

  async offer(params: PeerOffer): Promise<{ sdp: string }> {
    this.#validate(params.authorization)
    if (params.authorization.transport !== "webrtc") throw new Error("A WebRTC authorization is required")
    if (params.peerId !== params.authorization.peerId || !params.peerId) throw new Error("Peer ID does not match its authorization")
    if (!/^a=fingerprint:sha-256 [\dA-Fa-f:]+\r?$/mu.test(params.sdp)) throw new Error("An authenticated DTLS SHA-256 fingerprint is required")
    const purpose = params.authorization.purpose
    const inputProtocol = purpose === "desktop" ? acceptDesktopInput(params.sdp) : undefined
    const release = this.#reserve(params.peerId, params.authorization.expiresAt)
    let native: Promise<NativePeer>
    try {
    native = this.#native.create(params.peerId, {
      iceServers: params.iceServers,
      ...(purpose === "desktop" ? { video: params.options?.codec ?? "h264", audio: params.options?.audio ?? false } : {}),
    })
    } catch (error) { release(); throw error }
    const owned: AuthorizedPeer = {
      release,
      authorization: structuredClone(params.authorization), native, remoteSdp: params.sdp,
      audioOffered: purpose === "desktop" ? (params.options?.audio ?? false) : undefined,
      desktopStreams: purpose === "desktop" || purpose === "mux" ? this.#desktopStreams : undefined,
      timer: setTimeout(() => { void this.close(params.peerId).catch(error => console.error("Expired peer cleanup failed", error)) }, Date.parse(params.authorization.expiresAt) - this.#now()),
    }
    owned.timer.unref()
    this.#peers.set(params.peerId, owned)
    try {
      const peer = await native
      this.#live(params.peerId)
      const failure = (error: unknown) => {
        this.#signal(params.peerId, { kind: "error", error: error instanceof Error ? error.message : String(error) })
        void this.close(params.peerId).catch(cleanup => console.error("Peer cleanup failed", cleanup))
      }
      Object.assign(owned, this.#channels(params.peerId, owned, (data, isString) => {
        if (isString) return peer.sendText(TERMINAL_CHANNEL, data.toString("utf8"))
        if (purpose === "files") return peer.sendData(FILES_CHANNEL, data)
        return peer.sendData(AGENT_CHANNEL, data, true)
      }, failure))
      if (purpose === "mux") owned.mux = new AuthorizedMux({
        peer,
        authorize: () => { this.#live(params.peerId) },
        failed: failure,
        create: stream => {
          const permissions = this.#live(params.peerId).authorization.actions
          const required: Record<MuxPurpose, string[]> = {
            agent: ["agent:read"], terminal: ["terminal:read", "terminal:write"], files: ["files:read", "files:write"],
            preview: ["desktop:preview"],
          }
          if (!required[stream.purpose].some(action => permissions.includes(action))) throw new Error("Peer grant does not allow this stream")
          if (stream.purpose === "preview") {
            if (!owned.desktopStreams) throw new Error(MUX_PREVIEW_STOPPED)
            const previews = owned.desktopStreams.previews ??= new DesktopPreviews(this.#desktopPermissions)
            return previews.open(stream)
          }
          const failed = (error: unknown) => stream.close(error instanceof Error ? error : new Error(String(error)))
          const channels = this.#channels(params.peerId, owned, (data, isString, lane) => stream.send(isString ? data.toString("utf8") : data, lane), failed, stream.purpose)
          return {
            receive: data => {
              const bytes = typeof data === "string" ? Buffer.from(data) : Buffer.from(data.buffer, data.byteOffset, data.byteLength)
              channels.agent?.receive(bytes, typeof data === "string")
              channels.files?.receive(bytes, typeof data === "string")
              if (channels.terminal) {
                this.#live(params.peerId, "terminal:write")
                // PTY operations must not hold up output ACKs on this stream.
                void channels.terminal.receive(bytes, typeof data === "string").catch(failed)
              }
            },
            close: async () => { channels.agent?.close(); channels.terminal?.close(); await channels.files?.close() },
          }
        },
      })
      if (purpose === "desktop") owned.input = new DesktopInputChannel(peer,
        () => { this.#live(params.peerId, "desktop:stream") },
        () => { this.#live(params.peerId, "desktop:control") },
        () => { if (this.#peers.get(params.peerId) === owned) this.#syncDesktopControllers() },
        inputProtocol)
      if (purpose === "ports") {
        this.#live(params.peerId, "ports:forward")
        if (owned.authorization.actor.sourceMachine) await this.#checkPortConsent(params.peerId, owned)
        await peer.enablePortForwarding(Date.parse(owned.authorization.expiresAt))
        this.#live(params.peerId, "ports:forward")
      }
      if (purpose === "files" && owned.authorization.actor.sourceMachine) {
        await this.#checkFileConsent(params.peerId, owned)
      }
      // Candidate events can race answerOffer. Hold them until the answer SDP is bound.
      const answer = await peer.answerOffer(params.sdp)
      this.#live(params.peerId)
      owned.localSdp = answer
      void this.#events(params.peerId, owned, peer)
      return { sdp: inputProtocol ? answerDesktopInput(answer, inputProtocol) : answer }
    } catch (error) { await this.close(params.peerId); throw error }
  }

  #channels(id: string, owned: AuthorizedPeer, send: (data: Buffer, isString: boolean, lane?: "terminal" | "bulk") => Promise<void>, failure: (error: unknown) => void, purpose = owned.authorization.purpose): AuthorizedChannels {
    const channels: AuthorizedChannels = {}
    if (purpose === "agent") {
      const sessions: AgentChannelSessions = {
        journal: this.#agents.journal,
        ...(this.#superAgent ? {
          superAgent: (method: string, params: unknown) => {
            const readingHistory = method === "_deskfleet/super-agent/history" && !!params && typeof params === "object" && !("assign" in params && params.assign !== undefined)
            const readingFollowUp = method === "_deskfleet/super-agent/followUpSources"
              || method === "_deskfleet/super-agent/followUpRuns"
              || (method === "_deskfleet/super-agent/followUpAuth" && !!params && typeof params === "object" && (params as { action?: unknown }).action === "status")
            const readingFeedback = method === "_deskfleet/super-agent/feedbackProcess"
            const readingSummary = method === "_deskfleet/super-agent/summary" || method === "_deskfleet/super-agent/markRead"
            this.#live(id, method === "_deskfleet/super-agent/snapshot" || readingSummary || readingHistory || readingFollowUp || readingFeedback ? "agent:read" : "agent:execute")
            return this.#superAgent!(method, params, owned.authorization.actor)
          },
        } : {}),
        ...(this.#superAgentFeedback ? {
          superAgentFeedback: async (params, _actor, push) => {
            this.#live(id, "agent:read")
            let sub: Awaited<ReturnType<NonNullable<AgentChannelSessions["superAgentFeedback"]>>> | undefined
            sub = await this.#superAgentFeedback!(params, owned.authorization.actor, event => {
              try { this.#live(id, "agent:read"); push(event) }
              catch { sub?.unsubscribe() }
            })
            return sub
          },
        } : {}),
        onEvent: listener => this.#agents.onEvent(event => {
          try { this.#live(id, "agent:read"); listener(event) } catch { /* expiry closes subscriptions */ }
        }),
        onPreview: listener => this.#agents.onPreview?.(preview => {
          try { this.#live(id, "agent:read"); listener(preview) } catch { /* expiry closes subscriptions */ }
        }) ?? (() => {}),
        preview: sessionId => {
          this.#live(id, "agent:read")
          return this.#agents.preview?.(sessionId)
        },
        watchGit: async (sessionId, _actor, listener) => {
          this.#live(id, "git:read")
          if (!this.#agents.watchGit) throw new Error("Git observation is unavailable")
          return this.#agents.watchGit(sessionId, owned.authorization.actor, error => {
            try { this.#live(id, "git:read"); listener(error) } catch { /* expiry closes subscriptions */ }
          })
        },
        ...(this.#agents.attend ? { attend: (sessionId: string, connectionId: string, actor: AgentActor) => {
          this.#live(id, "agent:read")
          return this.#agents.attend!(sessionId, connectionId, actor)
        } } : {}),
        ...(this.#agents.leave ? { leave: (sessionId: string, connectionId: string) => {
          this.#live(id, "agent:read")
          this.#agents.leave!(sessionId, connectionId)
        } } : {}),
        leaveAll: this.#agents.leaveAll?.bind(this.#agents),
        onPresence: this.#agents.onPresence?.bind(this.#agents),
        presence: this.#agents.presence?.bind(this.#agents),
        handle: (method, value) => {
          const scope = AGENT_READ.has(method) ? "agent:read" : AGENT_EXECUTE.has(method) ? "agent:execute" : method.startsWith("_deskfleet/git/") ? "git:read" : undefined
          if (!scope) return Promise.reject(new Error("Manage Sessions through the backend API"))
          this.#live(id, scope)
          return this.#agents.handle(method, value, owned.authorization.actor)
        },
      }
      channels.agent = new AgentChannel(sessions, owned.authorization.actor, bytes => {
        this.#live(id, "agent:read")
        return send(Buffer.from(bytes), false)
      }, failure, owned.authorization.purpose === "mux" ? MUX_FRAME_BYTES - MUX_HEADER_BYTES : undefined)
    }
    if (purpose === "terminal") {
      channels.terminal = new TerminalChannel(this.#terminals, (text, lane) => {
        this.#live(id, "terminal:read")
        return send(Buffer.from(text), true, lane)
      }, failure, terminalId => {
        this.#live(id, "terminal:write")
        return this.#terminals.list().some(terminal => terminal.id === terminalId)
      })
    }
    if (purpose === "files") channels.files = new FilesChannel(
      new FilesService(
        this.#agents.sessionDirectory ? sessionId => this.#agents.sessionDirectory!(sessionId) : undefined,
        this.#agents.sessionAttachmentDirectory ? sessionId => this.#agents.sessionAttachmentDirectory!(sessionId) : undefined,
        this.#agents.draftAttachmentDirectory ? draftId => this.#agents.draftAttachmentDirectory!(draftId) : undefined,
        this.#agents.fileGrant && owned.authorization.actor.userId ? path => this.#agents.fileGrant!(owned.authorization.actor.userId!, path) : undefined,
      ),
      bytes => send(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength), false),
      method => { this.#live(id, fileAction(method)) },
      failure,
    )
    return channels
  }

  /** Only the authenticated central control link may prepare a local grant. */
  prepareLocal(params: LocalPeerGrant): void {
    this.#validate(params.authorization)
    if (params.authorization.transport !== "local" || !["agent", "terminal"].includes(params.authorization.purpose)) {
      throw new Error("A local Agent or terminal authorization is required")
    }
    if (!params.peerId || params.peerId !== params.authorization.peerId) throw new Error("Peer ID does not match its authorization")
    if (typeof params.token !== "string" || params.token.length < 32 || params.token.length > 256) throw new Error("Invalid local channel claim token")
    if ([...this.#peers.values()].filter(peer => peer.local?.token).length >= 16) throw new Error("Local peer claim capacity exceeded")
    const release = this.#reserve(params.peerId, params.authorization.expiresAt)
    const expires = Date.parse(params.authorization.expiresAt)
    const claimBy = Math.min(expires, this.#now() + 30_000)
    const timer = setTimeout(() => { void this.close(params.peerId).catch(() => {}) }, claimBy - this.#now())
    timer.unref()
    this.#peers.set(params.peerId, {
      release,
      authorization: structuredClone(params.authorization), timer,
      local: { token: params.token, claimBy },
    })
  }

  openLocal(id: string, token: string, owner: object, sink: LocalPeerSink): void {
    const owned = this.#live(id), local = owned.local
    if (!local || local.owner || !local.token) throw new Error("Local channel claim is unavailable")
    if (local.claimBy <= this.#now()) {
      void this.close(id).catch(() => {})
      throw new Error("Local channel claim has expired")
    }
    const actual = Buffer.from(token), expected = Buffer.from(local.token)
    if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) throw new Error("Invalid local channel claim token")
    // Consume the one-use secret before creating any subscriptions.
    local.token = undefined; local.owner = owner; local.close = sink.close
    clearTimeout(owned.timer)
    owned.timer = setTimeout(() => { void this.close(id).catch(() => {}) }, Date.parse(owned.authorization.expiresAt) - this.#now())
    owned.timer.unref()
    Object.assign(owned, this.#channels(id, owned, sink.send, error => {
      const detail = error instanceof Error ? error.message : String(error)
      void this.close(id, detail).catch(() => {})
    }))
  }

  sendLocal(id: string, owner: object, data: Buffer, isString: boolean): void {
    const owned = this.#live(id)
    if (!owned.local || owned.local.owner !== owner) throw new Error("Unknown local channel on this connection")
    if (owned.agent) owned.agent.receive(data, isString)
    if (owned.terminal) {
      this.#live(id, "terminal:write")
      // TerminalChannel keeps ordered operations while accepting output ACKs.
      void owned.terminal.receive(data, isString).catch(error => {
        void this.close(id, error instanceof Error ? error.message : String(error)).catch(() => {})
      })
    }
  }

  async closeLocal(id: string, owner: object): Promise<void> {
    const owned = this.#peers.get(id)
    if (!owned) return
    if (!owned.local || owned.local.owner !== owner) throw new Error("Unknown local channel on this connection")
    await this.close(id)
  }

  async candidate(id: string, candidate: IceCandidate): Promise<void> {
    const owned = this.#live(id)
    if (!owned.native || !owned.remoteSdp) throw new Error("A WebRTC peer is required")
    await (await owned.native).addIceCandidate(normalizeCandidate(candidate, owned.remoteSdp))
  }

  async start(id: string, options: Omit<DesktopStart, "sessionId">): Promise<void> {
    const owned = this.#live(id, "desktop:stream")
    if (owned.authorization.purpose !== "desktop" || !owned.native) throw new Error("A desktop peer is required")
    if (options.control) this.#live(id, "desktop:control")
    if (!owned.input) throw new Error("Desktop input negotiation is not complete")
    if (options.control) owned.input.assertControlSupported()
    if (owned.desktopStart) throw new Error(`Desktop stream is already ${owned.desktopStart}`)
    owned.desktopStart = "starting"
    const native = await owned.native
    try {
      this.#live(id, "desktop:stream")
      // Keep the pool captured at admission even if this registration is rebound
      // while the peer negotiates. Clients cannot choose the sharing scope.
      const streams = owned.desktopStreams!
      const { audio, ...capture } = options
      // Set delivery before capture can produce its first audio packet.
      if (audio !== undefined) native.setDesktopAudio(audio)
      await native.startDesktop(capture, streams.pool ??= createDesktopStreamPool())
      this.#live(id, "desktop:stream")
      owned.emulatorId = options.emulatorId
      await owned.input.started(options.control === true, options.audio ?? (owned.audioOffered === true))
      this.#live(id, "desktop:stream")
      owned.desktopStart = "started"
      if (options.preview !== true && !options.emulatorId) this.#markDesktopViewer(owned, true)
      this.#syncDesktopControllers()
    } catch (error) {
      const startupError = desktopStartupFailure(error, native.takeMediaFailure?.())
      try { await this.close(id) }
      catch (cleanup) {
        throw desktopStartupCleanupFailure(startupError, cleanup)
      }
      throw startupError
    }
  }

  async reconcile(grants: PeerAuthorization[]): Promise<void> {
    const valid = new Map(grants.map(grant => [grant.peerId, grant]))
    const outgoing = [...this.#initiators].map(([id, reconcile]) => reconcile(valid.get(id)))
    const incoming = [...this.#peers].map(async ([id, peer]) => {
      const grant = valid.get(id)
      // Reconciliation never replaces or extends an existing authorization.
      if (!grant || !isDeepStrictEqual(grant, peer.authorization) || Date.parse(grant.expiresAt) <= this.#now()) await this.close(id)
    })
    await Promise.all([...incoming, ...outgoing])
  }

  async #events(id: string, owned: AuthorizedPeer, peer: NativePeer): Promise<void> {
    try {
      while (this.#peers.get(id) === owned) {
        const event = await peer.nextEvent()
        if (this.#peers.get(id) !== owned) return
        if (!event) break
        this.#live(id)
        // Clipboard and motion must keep arriving while ordered paste waits for its clipboard barrier.
        void owned.input?.receive(event).catch(error => {
          this.#signal(id, { kind: "error", error: String(error) })
          void this.close(id).catch(() => {})
        })
        owned.mux?.receive(event)
        if (event.kind === "data" && event.data) {
          if (owned.agent && event.label === AGENT_CHANNEL) owned.agent.receive(event.data, event.isString === true)
          if (owned.files && event.label === FILES_CHANNEL) owned.files.receive(event.data, event.isString === true)
          if (owned.terminal && event.label === TERMINAL_CHANNEL) {
            this.#live(id, "terminal:write")
            void owned.terminal.receive(event.data, event.isString === true).catch(error => {
              this.#signal(id, { kind: "error", error: String(error) }); void this.close(id).catch(() => {})
            })
          }
        }
        if (!owned.drainingTerminalError) {
          if (event.kind === "iceCandidate" && event.candidate) this.#signal(id, { kind: "iceCandidate", candidate: normalizeCandidate(event.candidate, owned.localSdp!) })
          if (event.kind === "stateChanged" && event.state) this.#signal(id, { kind: "stateChanged", state: event.state })
        }
        if (event.kind === "error") {
          if (owned.drainingTerminalError) continue
          const reported = desktopErrorEvent(id, event.error ?? "Peer failed", event.reason)
          const bounded = truncateUtf8(reported.error, 2048)
          this.#signal(id, { kind: "error", error: bounded, ...(reported.reason ? { reason: reported.reason } : {}) })
          if (owned.authorization.purpose === "desktop" && owned.desktopStart === "started") {
            owned.drainingTerminalError = true
            // Release capture and input immediately, deliver the terminal error
            // over the open ordered channel, and let the viewer observe it before
            // tearing down the WebRTC transport.
            await owned.input?.reportError(bounded, reported.reason)
            owned.input?.close()
            await peer.stopDesktop?.().catch(error => console.error("Desktop stop after error failed", error))
            this.#markDesktopViewer(owned, false)
            this.#syncDesktopControllers()
            if (this.#peers.get(id) !== owned) return
            owned.terminalErrorTimer = setTimeout(() => {
              void this.close(id).catch(error => console.error("Drained desktop peer cleanup failed", error))
            }, this.#desktopErrorDrainMs)
            owned.terminalErrorTimer.unref()
            continue
          }
          break
        }
        if (event.state === "failed" || event.state === "closed" || event.kind === "dataChannelClosed") break
      }
    } catch (error) {
      if (this.#peers.get(id) === owned) this.#signal(id, { kind: "error", error: error instanceof Error ? error.message : String(error) })
    } finally { await this.close(id).catch(error => console.error("Peer cleanup failed", error)) }
  }

  async close(id: string, error?: string): Promise<void> {
    const closing = this.#closing.get(id)
    if (closing) return closing
    const peer = this.#peers.get(id)
    if (!peer) return
    this.#peers.delete(id)
    this.#markDesktopViewer(peer, false)
    this.#syncDesktopControllers()
    clearTimeout(peer.timer)
    clearTimeout(peer.terminalErrorTimer)
    clearTimeout(peer.portConsentTimer)
    clearTimeout(peer.fileConsentTimer)
    peer.agent?.close(); peer.terminal?.close()
    peer.input?.close()
    peer.local?.close?.(error)
    const pending = Promise.allSettled([peer.mux?.close(), peer.files?.close(), peer.native ? this.#native.close(id) : undefined]).then(results => {
      const failures = results.flatMap(result => result.status === "rejected" ? [result.reason] : [])
      if (failures.length) throw new AggregateError(failures, "Failed to close authorized peer")
    })
    this.#closing.set(id, pending)
    try { await pending }
    finally { this.#closing.delete(id); peer.release() }
  }

  /** The issuing lease reconciles outgoing grants and owns listener teardown. */
  async openPortTransport(
    id: string, expiresAt: string, config: PeerConfig, reconcile: (grant?: PeerAuthorization) => Promise<void>,
  ) {
    const expires = Date.parse(expiresAt)
    if (!id || !Number.isFinite(expires) || expires <= this.#now()) throw new Error("Invalid port grant")
    const release = this.#reserve(id, expiresAt)
    this.#initiators.set(id, reconcile)
    const finish = () => { this.#initiators.delete(id); release() }
    try {
      const peer = await this.#native.create(id, config)
      let closing: Promise<void> | undefined
      return { peer, close: () => closing ??= this.#native.close(id).finally(finish) }
    } catch (error) {
      finish()
      throw error
    }
  }

  #reserve(id: string, expiresAt: string): () => void {
    const now = this.#now(), expires = Date.parse(expiresAt)
    for (const [used, deadline] of this.#used) if (deadline <= now) this.#used.delete(used)
    if (this.#used.has(id)) throw new Error("Create a new peer for another connection")
    if (this.#initiators.size + this.#peers.size + this.#closing.size >= 64 || this.#used.size >= 4096) throw new Error("Registration peer capacity exceeded")
    const release = this.#admission.reserve(id, expires, now)
    this.#used.set(id, expires)
    return release
  }

  /** Emergency stop includes pending previews, preserving unrelated Mux streams. */
  async closeDesktopPeers(): Promise<number> {
    const results = await Promise.allSettled([...this.#peers.values()].map(async peer => {
      if (peer.authorization.purpose === "mux") {
        // Drop this peer's capture access even if its Mux is still negotiating.
        // Keep the original grant intact for reconciliation of sibling streams.
        peer.desktopStreams = undefined
        return peer.mux?.closePreviews() ?? 0
      }
      if (peer.authorization.purpose !== "desktop") return 0
      await this.close(peer.authorization.peerId)
      return 1
    }))
    const failures = results.flatMap(result => result.status === "rejected" ? [result.reason] : [])
    if (failures.length) throw new AggregateError(failures, "Failed to close remote desktop peers")
    return results.reduce((count, result) => count + (result.status === "fulfilled" ? result.value : 0), 0)
  }

  async closeAll(): Promise<void> {
    const results = await Promise.allSettled([...new Set([...this.#peers.keys(), ...this.#closing.keys()])].map(id => this.close(id)))
    const failures = results.flatMap(result => result.status === "rejected" ? [result.reason] : [])
    if (failures.length) throw new AggregateError(failures, "Failed to close authorized peers")
  }
}
