import type { PluginListenerHandle } from "@capacitor/core"
import type { CentralApi } from "@deskfleet/client/central"
import type { IceCandidate } from "@deskfleet/client/desktop-media"
import {
  PORTS_SERVICE_TIMEOUT_EVENT,
  type PortsApi,
  type PortsServiceTimeoutDetail,
} from "@deskfleet/client/ports"
import { PortForwards } from "@deskfleet/client/ports-controller"
import { connectPortPeer, type PortPeerFactory } from "@deskfleet/client/ports-signaling"

export { PORTS_SERVICE_TIMEOUT_EVENT, type PortsServiceTimeoutDetail }

export interface PortsBridgePlugin {
  portsCall(options: { request: string }): Promise<{ response: string }>
  addListener(
    eventName: "portsEvent",
    listenerFunc: (data: { payload: string }) => void,
  ): Promise<PluginListenerHandle>
}

interface NativePortsResponse<T> {
  result?: T
  error?: string
}

type NativePortsEvent =
  | { peerId: string; kind: "iceCandidate"; candidate: IceCandidate }
  | { peerId: string; kind: "open" }
  | { peerId: string; kind: "error"; error?: string }
  | { peerId?: string; kind: "serviceTimeout"; error?: string }

interface PeerEventSink {
  candidate(candidate: IceCandidate): void
  open(): void
  fail(error: Error): void
}

function parseResponse<T>(raw: string): T {
  const parsed = JSON.parse(raw) as NativePortsResponse<T>
  if (parsed.error) throw new Error(parsed.error)
  if (parsed.result === undefined) throw new Error("Missing native port forwarding result")
  return parsed.result
}

function dispatchPortsServiceTimeout(detail: PortsServiceTimeoutDetail): void {
  if (typeof window === "undefined" || typeof window.dispatchEvent !== "function") return
  window.dispatchEvent(new CustomEvent<PortsServiceTimeoutDetail>(PORTS_SERVICE_TIMEOUT_EVENT, { detail }))
}

/** Exposes native WebRTC loopback port forwarding through Capacitor's bridge. */
export function createCapacitorPortsApi(central: CentralApi, plugin: PortsBridgePlugin): PortsApi {
  const activePeers = new Map<string, PeerEventSink>()
  let sharedListener: Promise<PluginListenerHandle> | undefined

  const attachPeer = async (peerId: string, events: PeerEventSink): Promise<void> => {
    activePeers.set(peerId, events)
    if (!sharedListener) {
      const pending = plugin.addListener("portsEvent", ({ payload }) => {
        let event: NativePortsEvent
        try {
          event = JSON.parse(payload) as NativePortsEvent
        } catch {
          return
        }
        if (event.kind === "serviceTimeout") {
          const errorMessage = event.error || "Port forwarding stopped because the background service timed out."
          dispatchPortsServiceTimeout({ error: errorMessage })
          if (event.peerId) {
            activePeers.get(event.peerId)?.fail(new Error(errorMessage))
          } else {
            for (const sink of [...activePeers.values()]) sink.fail(new Error(errorMessage))
          }
          return
        }
        const sink = activePeers.get(event.peerId)
        if (!sink) return
        if (event.kind === "iceCandidate") sink.candidate(event.candidate)
        else if (event.kind === "open") sink.open()
        else if (event.kind === "error") sink.fail(new Error(event.error || "Port forwarding peer closed"))
      })
      sharedListener = pending
      void pending.catch(() => {
        if (sharedListener === pending) sharedListener = undefined
      })
    }
    await sharedListener
  }

  const detachPeer = async (peerId: string): Promise<void> => {
    activePeers.delete(peerId)
    if (activePeers.size === 0 && sharedListener) {
      const pending = sharedListener
      sharedListener = undefined
      const handle = await pending.catch(() => undefined)
      await handle?.remove().catch(() => {})
    }
  }

  return new PortForwards(central, (request, failed, signal) => {
    const peerId = globalThis.crypto.randomUUID()
    const factory: PortPeerFactory = async (iceServers, events) => {
      let closed = false
      let createPending: Promise<boolean> | undefined
      let closing: Promise<void> | undefined

      const call = async <T>(payload: Record<string, unknown>): Promise<T> => {
        const { response } = await plugin.portsCall({ request: JSON.stringify(payload) })
        return parseResponse<T>(response)
      }

      const close = (): Promise<void> => {
        if (closing) return closing
        closed = true
        signal.removeEventListener("abort", onAbort)
        closing = Promise.resolve().then(async () => {
          await detachPeer(peerId)
          const created = createPending ? await createPending.catch(() => false) : false
          if (created) await call<{ ok: boolean }>({ op: "close", peerId }).catch(() => {})
        })
        return closing
      }

      const onAbort = () => { void close().catch(() => {}) }
      signal.addEventListener("abort", onAbort, { once: true })
      if (signal.aborted) {
        await close()
        throw new Error("Port forwarding was cancelled")
      }

      try {
        await attachPeer(peerId, events)
        if (closed) throw new Error("Port forwarding was cancelled")
        const createCall = call<{ localPort: number }>({
          op: "create",
          peerId,
          iceServers: iceServers.map(server => ({
            urls: typeof server.urls === "string" ? [server.urls] : server.urls,
            username: server.username ?? "",
            credential: server.credential ?? "",
          })),
          localPort: request.localPort ?? 0,
          targetHost: request.targetHost ?? "127.0.0.1",
          targetPort: request.targetPort,
        })
        createPending = createCall.then(() => true, () => false)
        const { localPort } = await createCall
        if (closed) throw new Error("Port forwarding was cancelled")
        return {
          localPort,
          close,
          offer: async () => (await call<{ sdp: string }>({ op: "offer", peerId })).sdp,
          answer: async sdp => { await call<{ ok: boolean }>({ op: "answer", peerId, sdp }) },
          candidate: async candidate => { await call<{ ok: boolean }>({ op: "candidate", peerId, candidate }) },
        }
      } catch (error) {
        await close()
        throw error
      }
    }
    return connectPortPeer(central, request.target, factory, failed, signal)
  })
}
