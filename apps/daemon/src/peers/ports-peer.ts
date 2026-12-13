import { createPeer, type NativePeer, type PeerConfig } from "@deskfleet/native"
import type { PortForwardRequest } from "@deskfleet/client/ports"
import type { PeerSignaling } from "@deskfleet/client/peer-signaling"
import { connectPortPeer, type PortConnection, type PortPeerFactory } from "@deskfleet/client/ports-signaling"

export type OpenPortTransport = (config: PeerConfig) => Promise<{ peer: NativePeer; close(): Promise<void> }>

async function standalone(config: PeerConfig) {
  const peer = await createPeer(config)
  return { peer, close: () => peer.close() }
}

/** Shared by Desktop and daemon MCP. TCP payloads stay inside the native peer. */
export function createNativePortPeer(
  request: PortForwardRequest, signal: AbortSignal, options: { relayOnly?: boolean; open?: OpenPortTransport } = {},
): PortPeerFactory {
  return async (iceServers, events) => {
    const { open = standalone, ...config } = options
    const transport = await open({ ...config, iceServers: iceServers.map(server => ({
      urls: typeof server.urls === "string" ? [server.urls] : server.urls,
      username: server.username, credential: server.credential,
    })) })
    const { peer } = transport
    let closing: Promise<void> | undefined
    const close = () => {
      signal.removeEventListener("abort", abort)
      return closing ??= transport.close()
    }
    const abort = () => { void close().catch(() => {}) }
    signal.addEventListener("abort", abort, { once: true })
    if (signal.aborted) { await close(); throw new Error("Port forwarding was cancelled") }
    void (async () => {
      try {
        while (!closing) {
          const event = await peer.nextEvent()
          if (closing) return
          if (!event) { events.fail(new Error("Port forwarding peer closed")); return }
          if (event.kind === "iceCandidate" && event.candidate) events.candidate(event.candidate)
          else if (event.kind === "dataChannelOpen" && event.label === "deskfleet-ports") events.open()
          else if (event.kind === "error" || event.kind === "dataChannelClosed" || ["failed", "closed"].includes(event.state ?? "")) {
            events.fail(new Error(event.error ?? "Port forwarding peer closed")); return
          }
        }
      } catch (error) { if (!closing) events.fail(error instanceof Error ? error : new Error(String(error))) }
    })()
    try {
      const localPort = await peer.listenPortForward(request.localPort ?? 0, request.targetHost ?? "127.0.0.1", request.targetPort)
      return {
        localPort, close,
        offer: () => peer.createOffer(), answer: sdp => peer.acceptAnswer(sdp), candidate: value => peer.addIceCandidate(value),
      }
    } catch (error) { await close(); throw error }
  }
}

export function openNativePortForward(
  central: PeerSignaling, request: PortForwardRequest, failed: (error: Error) => void, signal: AbortSignal,
  open?: OpenPortTransport,
): Promise<PortConnection> {
  return connectPortPeer(central, request.target, createNativePortPeer(request, signal, { open }), failed, signal)
}
