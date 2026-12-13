import { isDeepStrictEqual } from "node:util"
import type { CentralApi, PeerGrant } from "@deskfleet/client/central"
import { HttpError } from "@deskfleet/client/request-diagnostics"
import { PortForwards } from "@deskfleet/client/ports-controller"
import type { PeerSignaling } from "@deskfleet/client/peer-signaling"
import type { RemoteMcpRequest } from "@deskfleet/protocol/generated/central-control"
import { z } from "zod"
import type { AuthorizedPeers } from "../peers/authorized-peers.ts"
import { openNativePortForward } from "../peers/ports-peer.ts"

const start = z.strictObject({
  machineId: z.string().trim().min(1),
  targetHost: z.enum(["127.0.0.1", "::1", "localhost"]).default("127.0.0.1"),
  targetPort: z.int().min(1).max(65535),
  localPort: z.int().min(0).max(65535).default(0),
})
type Delegation = Pick<RemoteMcpRequest, "sessionId" | "userId" | "deviceId">

/** One provider lease owns these listeners. Signaling IDs and credentials stay in the daemon. */
export class McpPortForwards {
  readonly #forwards: PortForwards
  readonly #teamId: string
  readonly #machineId: string

  constructor(
    source: { serverId: string; teamId: string; machineId: string; originId: string }, delegation: Delegation,
    peers: Pick<AuthorizedPeers, "openPortTransport">,
    remote: (request: RemoteMcpRequest, signal?: AbortSignal) => Promise<unknown>, onEvent: CentralApi["onEvent"],
  ) {
    this.#teamId = source.teamId
    this.#machineId = source.machineId
    const owner = z.object({
      id: z.literal(source.machineId), originId: z.literal(source.originId), sessionId: z.literal(delegation.sessionId),
    })
    this.#forwards = new PortForwards({ onEvent }, (request, failed, signal) => {
      const machineId = request.target.machineId
      const call = (args: Record<string, unknown>, cancel?: AbortSignal) => remote({
        ...delegation, operation: "portForward", machineId, arguments: args,
      }, cancel)
      let authorization: PeerGrant["authorization"]
      let observed = false, checkRequested = false
      let checking: Promise<void> | undefined
      const revoked = () => failed(new Error("Port forwarding authorization was revoked"))
      const checkMissing = async () => {
        try {
          while (checkRequested && !observed && !signal.aborted) {
            checkRequested = false
            try {
              await call({ action: "check", peerId: authorization.peerId }, signal)
            } catch (error) {
              if (error instanceof HttpError && [401, 403, 404].includes(error.status)) return revoked()
              // A transient signaling failure leaves the next snapshot to retry.
            }
          }
        } finally {
          checking = undefined
        }
      }
      const reconcile = async (current?: PeerGrant["authorization"]) => {
        if (signal.aborted) return
        if (current) {
          if (!isDeepStrictEqual(current, authorization)) return revoked()
          observed = true
          return
        }
        if (observed) return revoked()
        // The HTTP grant can overtake a queued WebSocket snapshot. Until a
        // snapshot has included this ID, confirm absence with the issuer.
        // An omission after a check started may reflect a newer revocation.
        checkRequested = true
        checking ??= Promise.resolve().then(checkMissing)
        return checking
      }
      const signaling: PeerSignaling = {
        onEvent,
        createPeer: async () => {
          const grant = await call({ action: "create" }) as PeerGrant
          const auth = grant.authorization
          if (!grant.peerId || auth.peerId !== grant.peerId || auth.serverId !== source.serverId
            || auth.teamId !== this.#teamId || auth.targetMachine.id !== machineId
            || auth.purpose !== "ports" || auth.transport !== "webrtc" || !auth.actions.includes("ports:forward")
            || auth.actor.kind !== "user" || auth.actor.userId !== delegation.userId || auth.actor.deviceId !== delegation.deviceId
            || !owner.safeParse(auth.actor.sourceMachine).success) {
            throw new Error("Invalid delegated port authorization")
          }
          authorization = auth
          return grant
        },
        offerPeer: async (peerId, sdp) => z.object({ sdp: z.string() }).parse(await call({ action: "offer", peerId, sdp })),
        candidatePeer: async (peerId, candidate) => { await call({ action: "candidate", peerId, candidate }) },
        closePeer: async peerId => { await call({ action: "close", peerId }) },
      }
      return openNativePortForward(signaling, request, failed, signal,
        config => peers.openPortTransport(authorization.peerId, authorization.expiresAt, config, reconcile))
    })
  }

  async dispatch(operation: "portForward" | "portForwards" | "portForwardStop", args: Record<string, unknown>, signal: AbortSignal) {
    signal.throwIfAborted()
    switch (operation) {
      case "portForward": {
        const { machineId, ...ports } = start.parse(args)
        if (machineId === this.#machineId) throw new Error("Select another machine")
        return this.#forwards.start({ target: { teamId: this.#teamId, machineId }, ...ports }, signal)
      }
      case "portForwards":
        z.strictObject({}).parse(args)
        return this.#forwards.list()
      case "portForwardStop": {
        const { id } = z.strictObject({ id: z.uuid() }).parse(args)
        const owned = (await this.#forwards.list()).some(entry => entry.id === id)
        if (owned) await this.#forwards.stop(id)
        return { stopped: owned }
      }
    }
  }

  close(): Promise<void> { return this.#forwards.close() }
}
