import { createPeer, type NativePeer, type PeerConfig } from "@deskfleet/native"
import type { PeerSignaling } from "@deskfleet/client/peer-signaling"
import { FilesRpcClient } from "@deskfleet/client/files-rpc"
import { connectFilePeer, type FilePeerFactory, type MachineFileTarget } from "@deskfleet/client/files-signaling"
import { FILES_CHANNEL } from "@deskfleet/protocol/files"

export type OpenFileTransport = (config: PeerConfig) => Promise<{ peer: NativePeer; close(): Promise<void> }>

async function standalone(config: PeerConfig) {
  const peer = await createPeer(config)
  return { peer, close: () => peer.close() }
}

/** Native files DataChannel for daemon MCP. Payloads stay off the control socket. */
export function createNativeFilePeer(options: { open?: OpenFileTransport } = {}): FilePeerFactory {
  return async (iceServers, events) => {
    const { open = standalone } = options
    const transport = await open({ iceServers: iceServers.map(server => ({
      urls: typeof server.urls === "string" ? [server.urls] : server.urls,
      username: server.username, credential: server.credential,
    })) })
    const { peer } = transport
    let closed = false
    const stopping = new AbortController()
    const waitForCapacity = () => new Promise<void>((resolve, reject) => {
      const ready = () => { stopping.signal.removeEventListener("abort", stop); resolve() }
      const timer = setTimeout(ready, 10)
      const stop = () => { clearTimeout(timer); stopping.signal.removeEventListener("abort", stop); reject(new Error("File peer closed")) }
      stopping.signal.addEventListener("abort", stop, { once: true })
      if (closed) stop()
    })
    void (async () => {
      try {
        while (!closed) {
          const event = await peer.nextEvent()
          if (closed) return
          if (!event) { events.fail(new Error("File peer closed")); return }
          if (event.kind === "data" && event.label === FILES_CHANNEL && event.data) {
            if (event.isString) throw new Error("File DataChannel requires binary frames")
            events.data(event.data)
          } else if (event.kind === "iceCandidate" && event.candidate) events.candidate(event.candidate)
          else if (event.kind === "dataChannelOpen" && event.label === FILES_CHANNEL) events.open()
          else if (event.kind === "error" || event.kind === "dataChannelClosed" || ["failed", "closed"].includes(event.state ?? "")) {
            events.fail(new Error(event.error ?? "File peer closed")); return
          }
        }
      } catch (error) { if (!closed) events.fail(error instanceof Error ? error : new Error(String(error))) }
    })()
    try { await peer.createDataChannel(FILES_CHANNEL) }
    catch (error) { closed = true; await transport.close(); throw error }
    return {
      offer: () => peer.createOffer(), answer: sdp => peer.acceptAnswer(sdp), candidate: value => peer.addIceCandidate(value),
      async send(bytes) {
        const data = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength), deadline = Date.now() + 5_000
        for (;;) {
          if (closed) throw new Error("File peer closed")
          try { await peer.sendData(FILES_CHANNEL, data); return }
          catch (error) {
            if (!/backpressure|send buffer is full/iu.test(error instanceof Error ? error.message : String(error))) throw error
            if (Date.now() >= deadline) throw new Error("File send buffer stalled", { cause: error })
          }
          await waitForCapacity()
        }
      },
      async close() { if (closed) return; closed = true; stopping.abort(); await transport.close() },
    }
  }
}

export function createNativeFileRpc(
  signaling: PeerSignaling, target: MachineFileTarget, open?: OpenFileTransport,
): FilesRpcClient {
  return new FilesRpcClient((receive, failed) =>
    connectFilePeer(signaling, target, createNativeFilePeer({ open }), receive, failed))
}
