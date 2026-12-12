import type { ControlMethod, ControlMethods, DaemonEvent } from "@deskfleet/protocol/control"
import type { PeerAuthorization } from "@deskfleet/protocol/central"
import { parseControlRequest } from "../control/request.ts"
import type { startDaemon } from "../daemon.ts"
import type { MachineOperations } from "../machine/operations.ts"
import { AuthorizedPeers } from "../peers/authorized-peers.ts"

const actor = { kind: "user", userId: "smoke-user", deviceId: "smoke-device" } as const

export function machineCaller(operations: MachineOperations) {
  return <M extends ControlMethod>(method: M, params: ControlMethods[M]["params"]) =>
    operations.handle(method, params, actor) as Promise<ControlMethods[M]["result"]>
}

/** The smoke runner supplies the verified principal and issues the grants normally supplied by the backend. */
export function createMachineFixture(daemon: Awaited<ReturnType<typeof startDaemon>>, onEvent: (event: DaemonEvent) => void) {
  const machine = daemon.registrations.current
  const identity = machine.central.status().identity
  const credentials = { serverUrl: "https://backend.example", serverId: "smoke", teamId: "team", machineId: identity.machineId, token: "smoke" }
  const peers = new AuthorizedPeers({
    peers: daemon.peers, agents: machine.agents, terminals: machine.terminals, identity,
    signal: (sessionId, event) => onEvent({ sessionId, ...event }),
  })
  peers.bind(credentials)
  const unsubscribes = [
    machine.catalog.onChange(onEvent), machine.terminals.onChange(onEvent),
    machine.providers.onChanged(() => onEvent({ kind: "providersChanged" })),
  ]

  const manage = (method: string, params: unknown) => machine.operations.handle(method, params, actor)
  async function dispatch(method: string, params: unknown) {
    if (method.startsWith("_deskfleet/")) return manage(method, params)
    const request = parseControlRequest({ id: 0, method, params })
    switch (request.method) {
      case "offer":
      case "agentOffer":
      case "terminalOffer": {
        const purpose = request.method === "agentOffer" ? "agent" : request.method === "terminalOffer" ? "terminal" : "desktop"
        const actions = { agent: ["agent:read", "agent:execute", "git:read"], terminal: ["terminal:read", "terminal:write"], desktop: ["desktop:stream"] }
        const now = Date.now()
        const peerId = request.params.sessionId
        const authorization: PeerAuthorization = {
          peerId, serverId: credentials.serverId, teamId: credentials.teamId, actor,
          targetMachine: { id: credentials.machineId, originId: identity.originId, localMachineId: identity.machineId },
          purpose, transport: "webrtc", actions: actions[purpose],
          issuedAt: new Date(now).toISOString(), expiresAt: new Date(now + 3_600_000).toISOString(),
        }
        return peers.offer({ peerId, authorization, sdp: request.params.sdp, iceServers: [],
          ...(request.method === "offer" ? { options: { codec: request.params.codec, audio: request.params.audio } } : {}) })
      }
      case "candidate": await peers.candidate(request.params.sessionId, request.params.candidate); return null
      case "close": await peers.close(request.params.sessionId); return null
      default: return manage(method, params)
    }
  }

  return {
    dispatch,
    call: <M extends ControlMethod>(method: M, params: ControlMethods[M]["params"]) => dispatch(method, params) as Promise<ControlMethods[M]["result"]>,
    close: async () => { for (const unsubscribe of unsubscribes) unsubscribe(); await peers.closeAll() },
  }
}
