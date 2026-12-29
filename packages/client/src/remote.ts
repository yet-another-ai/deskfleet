import { providerActions } from "./providers.ts"
import { withCentralRequestTrigger } from "./reporting-central.ts"
import { relayFailureMessage, type RelayDeniedReason } from "./relay.ts"
import { observePeerGrant, type PeerConnectionTelemetry } from "./peer-telemetry.ts"
import type { DeskfleetDesktopApi, HostApi } from "./desktop-api.ts"
import type { CentralApi, CentralEvent, Machine } from "./central.ts"
import { isAgentManagementMethod, type AgentManagementMethod, type ManagementMethod, type ManagementMethods } from "@deskfleet/protocol/management"
import type { DesktopEvent, DesktopOffer, DesktopStart, IceCandidate } from "./desktop-media.ts"
import type { TerminalOffer } from "@deskfleet/protocol/control"
import type { AgentMethod, AgentMethods } from "@deskfleet/protocol/agent"
import type { TerminalSummary } from "./terminal.ts"
import { LocalDataChannel } from "./local-channels.ts"
import type { DataChannel } from "./data-channel.ts"
import type { ChannelState } from "./message-channel-connection.ts"
import { getMachineMux, supportsMachineMux } from "./mux-client.ts"
import { MuxDataChannel } from "./mux-data-channel.ts"
import { desktopPreview } from "./desktop-preview.ts"

interface Peer { id: string; relayDeniedReason?: RelayDeniedReason | null; timer: ReturnType<typeof setTimeout>; telemetry: PeerConnectionTelemetry }

const managementReads = new Set<string>(["_deskfleet/agent/configuration", "_deskfleet/agent/usage", "_deskfleet/session/configuration", "_deskfleet/session/list", "_deskfleet/command/get", "_deskfleet/git/branches"])

export type ReadSidebarSession = (teamId: string, machineId: string, sessionId: string) => ReturnType<CentralApi["sessions"]>

/** One opened machine owns this adapter until its account/Team scope is released. */
export function remoteMachineClient(host: HostApi, central: CentralApi, machine: Machine, options: { local?: boolean; rosterReady?: boolean; managedSync?: boolean; readSidebarSession?: ReadSidebarSession } = {}): { api: DeskfleetDesktopApi; refreshCatalog(): void; invalidateCatalog(): void; updateMachine(value: Machine, rosterRefreshed?: boolean): void; setLocal(local: boolean): void; dispose(): void } {
  const user = withCentralRequestTrigger(central, "user")
  const automatic = withCentralRequestTrigger(central, "background")
  const snapshotWithProgress = (sessionId: string) => central.session(machine.teamId, machine.id, sessionId, true)
  const listSessions = (opts?: { background?: boolean; sessionId?: string }) => {
    if (opts?.background && opts.sessionId && options.readSidebarSession) {
      return options.readSidebarSession(machine.teamId, machine.id, opts.sessionId)
    }
    return (opts?.background ? automatic : central).sessions(machine.teamId, machine.id, opts?.sessionId)
  }
  let local = options.local === true && host.platform !== "web"
  const localChannels = new Map<string, DataChannel>()
  const peers = new Map<string, Peer>()
  const events = new Set<(event: DesktopEvent) => void>()
  const catalogEvents = new Set<(sessionId?: string, source?: "inventory") => void>()
  const inventoryHints = new Set<string | undefined>()
  let catalogRead: ReturnType<CentralApi["catalog"]> | undefined
  const writeAvailability = new Set<(available: boolean) => void>()
  const providerEvents = new Set<() => void>()
  const terminalEvents = new Set<() => void>()
  let disposed = false
  let online = machine.online
  let awaitingRoster = options.rosterReady === false
  const canWrite = () => !disposed && online && !awaitingRoster
  function notifyWriteAvailability() {
    for (const listener of writeAvailability) listener(canWrite())
  }
  // The central catalog carries the Team's current name for the machine, including later renames.
  let name = machine.name
  let knownTerminals: TerminalSummary[] = []
  const emit = (event: DesktopEvent) => { for (const listener of events) listener(event) }
  function readCatalog(background?: boolean) {
    if (!background) return central.catalog(machine.teamId, machine.id)
    // Workspace and provider projections consume the same response. A later
    // invalidation must never join a read started before that notification.
    if (catalogRead) return catalogRead
    const pending = automatic.catalog(machine.teamId, machine.id).finally(() => {
      if (catalogRead === pending) catalogRead = undefined
    })
    catalogRead = pending
    return pending
  }
  function refreshCatalog(sessionId?: string, source?: "inventory"): void {
    if (!sessionId) catalogRead = undefined
    for (const listener of catalogEvents) listener(sessionId, source)
    if (!sessionId) for (const listener of providerEvents) listener()
  }
  const unsubscribe = central.onEvent((event: CentralEvent) => {
    if (event.type === "peerEvent" || event.type === "peerRevoked") {
      for (const [sessionId, peer] of peers) {
        if (peer.id !== event.peerId) continue
        if (event.type === "peerEvent") {
          if (event.event.kind === "stateChanged" && "state" in event.event) {
            const state = String(event.event.state).toLowerCase()
            if (state === "connected") peer.telemetry.connected()
            else if (state === "failed") peer.telemetry.failed()
          } else if (event.event.kind === "error") peer.telemetry.failed()
          emit({ ...event.event, sessionId } as DesktopEvent)
        }
        else emit({ sessionId, kind: "error", error: event.reason })
        break
      }
    } else if (event.type === "connection") {
      // The account reloads the roster after reconnect. Cached presence must not
      // trigger a terminal RPC before that shared read has completed.
      awaitingRoster = true
      notifyWriteAvailability()
    } else if (event.type === "catalogChanged" && event.teamId === machine.teamId && event.machineId === machine.id) {
      if (options.managedSync) {
        if (!event.sessionId) catalogRead = undefined
        return
      }
      if (!inventoryHints.size) queueMicrotask(() => {
        const batch = [...inventoryHints]
        inventoryHints.clear()
        if (!disposed) for (const id of batch) refreshCatalog(id, "inventory")
      })
      inventoryHints.add(event.sessionId)
    } else if (event.type === "terminalsChanged" && event.teamId === machine.teamId && event.machineId === machine.id) {
      // Roster recovery already reconciles the full list, including missed hints.
      if (online && !awaitingRoster) for (const listener of terminalEvents) listener()
    } else if (event.type === "presence" && event.teamId === machine.teamId && event.machineId === machine.id) {
      online = event.online
      notifyWriteAvailability()
      if (!awaitingRoster) for (const listener of catalogEvents) listener()
    }
  })
  const connectChannel = (purpose: "agent" | "terminal") => (sessionId: string) => {
    if (disposed) throw new Error("Machine connection was closed")
    if (!host.localChannels) throw new Error("Local message channels are unavailable")
    const channel = new LocalDataChannel(host.localChannels, { connectionId: sessionId, teamId: machine.teamId, machineId: machine.id, purpose })
    localChannels.set(sessionId, channel)
    channel.addEventListener("close", () => { localChannels.delete(sessionId) }, { once: true })
    return channel
  }
  const messageChannel = (purpose: "agent" | "terminal" | "preview") => {
    if (local && purpose !== "preview") return connectChannel(purpose)
    if (!supportsMachineMux(machine) || (host.platform !== "web" && !host.muxChannels)) return undefined
    return (sessionId: string): DataChannel => {
      if (disposed) throw new Error("Machine connection was closed")
      const target = { teamId: machine.teamId, machineId: machine.id }
      const channel = new MuxDataChannel(() => {
        if (host.platform !== "web" && host.muxChannels) {
          return new LocalDataChannel(host.muxChannels, { ...target, connectionId: sessionId, purpose })
        }
        const pool = getMachineMux(central)
        pool.observe(machine)
        return pool.open(target, purpose)
      })
      localChannels.set(sessionId, channel)
      channel.addEventListener("close", () => localChannels.delete(sessionId), { once: true })
      return channel
    }
  }
  const preview = () => {
    if (machine.capabilities.desktopPreview !== "jpeg-v1") return undefined
    const channel = messageChannel("preview")
    return channel && desktopPreview(channel)
  }
  const signaling = (purpose: "agent" | "terminal" | "desktop") => ({
    ...(purpose !== "desktop" ? { connectChannel: messageChannel(purpose) } : {}),
    async prepare(sessionId: string): Promise<RTCIceServer[]> {
      const grant = await central.createPeer(machine.teamId, machine.id, purpose)
      if (disposed) { await central.closePeer(grant.peerId); throw new Error("Machine connection was closed") }
      const expiresAt = Date.parse(grant.authorization.expiresAt)
      if (!Number.isFinite(expiresAt) || expiresAt <= Date.now()) {
        await central.closePeer(grant.peerId)
        throw new Error("Peer authorization has expired")
      }
      const timer = setTimeout(() => emit({ sessionId, kind: "error", error: "Peer authorization has expired. Reconnect to continue." }), expiresAt - Date.now())
      peers.set(sessionId, { id: grant.peerId, timer, relayDeniedReason: grant.relayDeniedReason, telemetry: observePeerGrant(purpose, grant, machine.teamId) })
      return grant.iceServers
    },
    connectionFailure: (sessionId: string) => relayFailureMessage(peers.get(sessionId)?.relayDeniedReason),
    connectionFailureReason: (sessionId: string) => peers.get(sessionId)?.relayDeniedReason,
    async offer(options: TerminalOffer | DesktopOffer): Promise<{ sdp: string }> {
      const peer = peers.get(options.sessionId)
      if (!peer) throw new Error("Peer authorization is missing")
      const media = "codec" in options ? { codec: options.codec, audio: options.audio } : undefined
      try { return await central.offerPeer(peer.id, options.sdp, media) }
      catch (error) { peer.telemetry.failed(); throw error }
    },
    async candidate(sessionId: string, candidate: IceCandidate): Promise<void> {
      const peer = peers.get(sessionId)
      if (!peer) throw new Error("Peer authorization is missing")
      await central.candidatePeer(peer.id, candidate)
    },
    async close(sessionId: string): Promise<void> {
      const channel = localChannels.get(sessionId)
      if (channel) { channel.close(); return }
      const peer = peers.get(sessionId)
      if (!peer) return
      peers.delete(sessionId); clearTimeout(peer.timer)
      await central.closePeer(peer.id)
    },
    onEvent(listener: (event: DesktopEvent) => void) { events.add(listener); return () => { events.delete(listener) } },
  })
  const rpc = <M extends ManagementMethod>(method: M, params: ManagementMethods[M]["params"]) =>
    central.rpc(machine.teamId, machine.id, method, params)
  const userRpc = <M extends ManagementMethod>(method: M, params: ManagementMethods[M]["params"]) =>
    user.rpc(machine.teamId, machine.id, method, params)
  const control = <M extends AgentMethod>(method: M, params: AgentMethods[M]["params"], channelState?: ChannelState) => {
    if (!isAgentManagementMethod(method) || local && method === "_deskfleet/git/branches") return undefined
    if (method === "_deskfleet/session/list" && (!online || awaitingRoster)) return undefined
    // Only reuse the caller's existing Agent grant. A Terminal or Workspace Agent
    // on this registration cannot carry the Session reader's requests.
    if (local && host.localChannels && channelState === "connected"
      && (method === "_deskfleet/session/configuration" || method === "_deskfleet/command/get" || method === "_deskfleet/agent/usage")) return undefined
    // Read project menu choices over the selected local registration's granted Agent channel.
    if (local && host.localChannels && method === "_deskfleet/agent/configuration"
      && "includeMatrix" in params && params.includeMatrix === false) return undefined
    const backgroundRelease = method === "_deskfleet/agent/configuration" && "release" in params && params.release === true
    const api = method === "_deskfleet/session/read" || method === "_deskfleet/session/list" || backgroundRelease ? automatic : managementReads.has(method) ? central : user
    return api.rpc<M & AgentManagementMethod>(machine.teamId, machine.id, method, params as ManagementMethods[M & AgentManagementMethod]["params"])
  }
  const api: DeskfleetDesktopApi = {
    ...host,
    target: { id: machine.id, teamId: machine.teamId, local, lastSeen: machine.lastSeenAt ?? undefined },
    catalog: {
      list: async options => {
        if (options?.live && (!options.background || (online && !awaitingRoster))) {
          const rpcClient = options.background ? automatic : user
          return { ...await rpcClient.rpc(machine.teamId, machine.id, "catalogList", {}), machineName: name }
        }
        const { snapshot } = await readCatalog(options?.background)
        name = snapshot.machineName
        return snapshot
      },
      createWorkspace: (name, directories, trusted) => userRpc("workspaceCreate", { name, directories, ...(trusted === undefined ? {} : { trusted }) }),
      updateWorkspace: (workspaceId, name, directories, trusted) => userRpc("workspaceUpdate", { workspaceId, name, directories, ...(trusted === undefined ? {} : { trusted }) }),
      deleteWorkspace: async workspaceId => (await userRpc("workspaceDelete", { workspaceId })) ?? undefined,
      onWriteAvailability(listener) {
        writeAvailability.add(listener)
        listener(canWrite())
        return () => { writeAvailability.delete(listener) }
      },
      onChanged: listener => { catalogEvents.add(listener); return () => { catalogEvents.delete(listener) } },
    },
    filesystem: { listDirectories: path => rpc("directoryList", path === undefined ? {} : { path }) },
    system: { status: () => rpc("systemStatus", {}) },
    providers: {
      display: async options => (await readCatalog(options?.background)).providers ?? { providers: [] },
      list: options => (options?.background ? automatic : central).rpc(machine.teamId, machine.id, "providerList", {}),
      ...providerActions(userRpc),
      onChanged: listener => { providerEvents.add(listener); return () => { providerEvents.delete(listener) } },
    },
    agent: {
      ...signaling("agent"),
      control,
      history: {
        parallel: () => !local,
        available: () => online,
        liveReady: () => online && !awaitingRoster,
        list: async options => (await listSessions(options)).map(snapshot => ({
          ...snapshot.session,
          lastMessageAt: snapshot.session.lastMessageAt ?? snapshot.turns.reduce<string | undefined>((latest, t) => t.endedAt && (!latest || t.endedAt > latest) ? t.endedAt : latest, undefined),
          working: snapshot.permissions?.some(permission => permission.state === "pending") ? "permission" as const
            : snapshot.elicitations?.some(elicitation => elicitation.state === "pending") ? "question" as const
            : snapshot.turns.some(turn => ["starting", "running", "cancelling"].includes(turn.state)),
        })),
        snapshot: async sessionId => (await snapshotWithProgress(sessionId)).snapshot,
        snapshotWithProgress,
        events: async (sessionId, after, limit, preview, contentPage, tail) =>
          (await central.events(machine.teamId, machine.id, sessionId, after, limit, preview, contentPage, tail)).events,
      },
    },
    terminal: {
      ...signaling("terminal"),
      async list() {
        if (online && !awaitingRoster) knownTerminals = await automatic.rpc(machine.teamId, machine.id, "terminalList", {})
        return knownTerminals
      },
      multiplexed: !local && !!messageChannel("terminal"),
      dial: options => userRpc("terminalDial", options), hangup: async terminalId => { await userRpc("terminalHangup", { terminalId }) },
      onListChanged: listener => { terminalEvents.add(listener); return () => { terminalEvents.delete(listener) } },
      onSessionEvent: () => () => {},
    },
    desktop: {
      ...signaling("desktop"),
      ...(host.nativeDesktop ? { openNative: (options: import("./native-desktop.ts").NativeDesktopOptions) => {
        if (disposed) return Promise.reject(new Error("Machine connection was closed"))
        return host.nativeDesktop!.open({ ...options, target: { teamId: machine.teamId, machineId: machine.id } })
      } } : {}),
      target: async options => {
        // Enrollment precedes the daemon's first capability report. Read the
        // current record so discovery also sees later capture-permission changes.
        const current = (await (options?.background ? automatic : central).machines(machine.teamId)).find(value => value.id === machine.id)
        if (!current) throw new Error("Machine is no longer available in this team")
        return {
          id: machine.id, name, online, desktop: current.capabilities.desktop === true,
          ...(typeof current.capabilities.platform === "string" ? { platform: current.capabilities.platform } : {}),
        }
      },
      capabilities: options => rpc("capabilities", options ?? {}),
      preview: preview(),
      androidEmulators: () => rpc("androidEmulatorList", {}),
      startAndroidEmulator: id => userRpc("androidEmulatorStart", { id }),
      stopAndroidEmulator: async id => { await userRpc("androidEmulatorStop", { id }) },
      androidEmulatorAction: async (id, action) => { await userRpc("androidEmulatorAction", { id, action }) },
      daemonVersion: async () => (await rpc("systemStatus", {})).daemonVersion,
      start: ({ sessionId, ...options }: DesktopStart) => {
        const peer = peers.get(sessionId)
        if (!peer) return Promise.reject(new Error("Peer authorization is missing"))
        return central.startPeer(peer.id, options)
      },
    },
  }
  return {
    api,
    refreshCatalog,
    invalidateCatalog() { catalogRead = undefined },
    // A refreshed roster repairs presence events missed during signaling loss,
    // without replacing the adapter or revoking its still-authorized peers.
    updateMachine(value, rosterRefreshed = false) {
      if (value.id !== machine.id || value.teamId !== machine.teamId) throw new Error("Cannot rebind a machine adapter to another registration")
      const refresh = awaitingRoster && rosterRefreshed
      if (refresh) awaitingRoster = false
      machine = value
      api.desktop.preview = preview()
      api.agent.connectChannel = messageChannel("agent")
      api.terminal.connectChannel = messageChannel("terminal")
      api.terminal.multiplexed = !local && !!api.terminal.connectChannel
      const lastSeen = value.lastSeenAt ?? undefined
      if (!refresh && online === value.online && name === value.name && api.target!.lastSeen === lastSeen) return
      online = value.online
      notifyWriteAvailability()
      name = value.name
      api.target!.lastSeen = lastSeen
      // Even unchanged metadata can hide catalog/history changes missed offline.
      if (refresh) {
        // Invalidate first so a list read started before disconnect gets a
        // follow-up. The catalog refresh can then share the new read.
        if (online) for (const listener of terminalEvents) listener()
        refreshCatalog()
      } else if (!awaitingRoster) for (const listener of catalogEvents) listener()
    },
    // The surface detaches its viewers first; management subscriptions and caches stay in place.
    setLocal(value) {
      local = value && host.platform !== "web"
      api.target!.local = local
      api.agent.connectChannel = messageChannel("agent")
      api.terminal.connectChannel = messageChannel("terminal")
      api.terminal.multiplexed = !local && !!api.terminal.connectChannel
    },
    dispose() {
      disposed = true
      notifyWriteAvailability()
      writeAvailability.clear()
      unsubscribe()
      for (const channel of localChannels.values()) channel.close()
      for (const [id] of peers) void api.agent.close(id).catch(() => {})
      events.clear(); catalogEvents.clear(); providerEvents.clear(); terminalEvents.clear()
    },
  }
}
