import { isDeepStrictEqual } from "node:util"
import type { CentralApi, PeerGrant } from "@deskfleet/client/central"
import { HttpError } from "@deskfleet/client/request-diagnostics"
import type { PeerSignaling } from "@deskfleet/client/peer-signaling"
import type { FileEndpoint } from "@deskfleet/protocol/files"
import type { RemoteMcpRequest } from "@deskfleet/protocol/generated/central-control"
import { z } from "zod"
import type { AuthorizedPeers } from "../peers/authorized-peers.ts"
import { createNativeFileRpc } from "../peers/files-peer.ts"
import { dispatchRemoteFileTransfer } from "./files.ts"

type Delegation = Pick<RemoteMcpRequest, "sessionId" | "userId" | "deviceId">
type FileAccess = "read" | "write"

/** One provider lease owns these peers. Signaling IDs and credentials stay in the daemon. */
export class McpFiles {
  readonly #teamId: string
  readonly #machineId: string
  readonly #source: { serverId: string; teamId: string; machineId: string; originId: string }
  readonly #delegation: Delegation
  readonly #peers: Pick<AuthorizedPeers, "openPortTransport">
  readonly #remote: (request: RemoteMcpRequest, signal?: AbortSignal) => Promise<unknown>
  readonly #onEvent: CentralApi["onEvent"]
  readonly #clients = new Set<FileEndpoint>()

  constructor(
    source: { serverId: string; teamId: string; machineId: string; originId: string }, delegation: Delegation,
    peers: Pick<AuthorizedPeers, "openPortTransport">,
    remote: (request: RemoteMcpRequest, signal?: AbortSignal) => Promise<unknown>, onEvent: CentralApi["onEvent"],
  ) {
    this.#source = source
    this.#teamId = source.teamId
    this.#machineId = source.machineId
    this.#delegation = delegation
    this.#peers = peers
    this.#remote = remote
    this.#onEvent = onEvent
  }

  async transfer(
    operation: "fileUpload" | "fileDownload" | "fileCopy", params: Record<string, unknown>, signal?: AbortSignal,
  ) {
    return dispatchRemoteFileTransfer(operation, params, (machineId, access) => this.#endpoint(machineId, access, signal), signal)
  }

  async close(): Promise<void> {
    await Promise.allSettled([...this.#clients].map(client => client.close()))
    this.#clients.clear()
  }

  async #endpoint(machineId: string, access: FileAccess, signal?: AbortSignal): Promise<FileEndpoint> {
    signal?.throwIfAborted()
    if (machineId === this.#machineId) throw new Error("Select another machine")
    const owner = z.object({
      id: z.literal(this.#source.machineId), originId: z.literal(this.#source.originId), sessionId: z.literal(this.#delegation.sessionId),
    })
    const call = (args: Record<string, unknown>, cancel?: AbortSignal) => this.#remote({
      ...this.#delegation, operation: "filePeer", machineId, arguments: args,
    }, cancel)
    let authorization: PeerGrant["authorization"]
    let observed = false, checkRequested = false
    let checking: Promise<void> | undefined
    let client: FileEndpoint | undefined
    const revoked = () => {
      void client?.close()
      throw new Error("File transfer authorization was revoked")
    }
    const checkMissing = async () => {
      try {
        while (checkRequested && !observed && !signal?.aborted) {
          checkRequested = false
          try {
            await call({ action: "check", peerId: authorization.peerId }, signal)
          } catch (error) {
            if (error instanceof HttpError && [401, 403, 404].includes(error.status)) return revoked()
          }
        }
      } finally {
        checking = undefined
      }
    }
    const reconcile = async (current?: PeerGrant["authorization"]) => {
      if (signal?.aborted) return
      if (current) {
        if (!isDeepStrictEqual(current, authorization)) return revoked()
        observed = true
        return
      }
      if (observed) return revoked()
      checkRequested = true
      checking ??= Promise.resolve().then(checkMissing)
      return checking
    }
    const signaling: PeerSignaling = {
      onEvent: this.#onEvent,
      createPeer: async () => {
        const grant = await call({ action: "create", access }) as PeerGrant
        const auth = grant.authorization
        if (!grant.peerId || auth.peerId !== grant.peerId || auth.serverId !== this.#source.serverId
          || auth.teamId !== this.#teamId || auth.targetMachine.id !== machineId
          || auth.purpose !== "files" || auth.transport !== "webrtc" || !auth.actions.includes("files:read")
          || (access === "write" && !auth.actions.includes("files:write"))
          || auth.actor.kind !== "user" || auth.actor.userId !== this.#delegation.userId || auth.actor.deviceId !== this.#delegation.deviceId
          || !owner.safeParse(auth.actor.sourceMachine).success) {
          throw new Error("Invalid delegated file authorization")
        }
        authorization = auth
        return grant
      },
      offerPeer: async (peerId, sdp) => z.object({ sdp: z.string() }).parse(await call({ action: "offer", peerId, sdp })),
      candidatePeer: async (peerId, candidate) => { await call({ action: "candidate", peerId, candidate }) },
      closePeer: async peerId => { await call({ action: "close", peerId }) },
    }
    client = createNativeFileRpc(signaling, { kind: "machine", teamId: this.#teamId, machineId },
      config => this.#peers.openPortTransport(authorization!.peerId, authorization!.expiresAt, config, reconcile))
    this.#clients.add(client)
    return client
  }
}
