import { FILES_CHANNEL } from "@deskfleet/protocol/files"
import { FILE_WIRE_CHUNK_BYTES } from "@deskfleet/protocol/files-wire"
import type { CentralApi } from "./central.ts"
import { FilesRpcClient } from "./files-rpc.ts"
import { connectFilePeer, type FilePeerFactory, type MachineFileTarget } from "./files-signaling.ts"
import { getMachineMux } from "./mux-client.ts"

const FILE_LOW_WATER_BYTES = 4 * 1024 * 1024
const FILE_HIGH_WATER_BYTES = 8 * 1024 * 1024

const browserPeer: FilePeerFactory = async (iceServers, events) => {
  const peer = new RTCPeerConnection({ iceServers })
  const channel = peer.createDataChannel(FILES_CHANNEL, { ordered: true })
  channel.binaryType = "arraybuffer"
  channel.bufferedAmountLowThreshold = FILE_LOW_WATER_BYTES
  let closed = false
  const failed = () => { if (!closed) events.fail(new Error("File DataChannel closed")) }
  channel.onopen = () => events.open()
  channel.onclose = failed; channel.onerror = failed
  channel.onmessage = ({ data }) => {
    if (!(data instanceof ArrayBuffer)) { events.fail(new Error("File DataChannel requires binary frames")); return }
    events.data(new Uint8Array(data))
  }
  peer.onconnectionstatechange = () => { if (["failed", "closed"].includes(peer.connectionState)) failed() }
  peer.onicecandidate = ({ candidate }) => {
    if (!candidate || closed) return
    const value = candidate.toJSON()
    events.candidate({ candidate: value.candidate ?? "", sdpMid: value.sdpMid ?? undefined, sdpMlineIndex: value.sdpMLineIndex ?? undefined, usernameFragment: value.usernameFragment ?? undefined })
  }
  function capacity(): Promise<void> {
    if (channel.readyState !== "open") return Promise.reject(new Error("File DataChannel is not open"))
    if (channel.bufferedAmount <= FILE_HIGH_WATER_BYTES) return Promise.resolve()
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timeout); channel.removeEventListener("bufferedamountlow", done)
        channel.removeEventListener("close", lost); channel.removeEventListener("error", lost)
      }
      const done = () => { cleanup(); resolve() }
      const lost = () => { cleanup(); reject(new Error("File send interrupted")) }
      const timeout = setTimeout(lost, 30_000)
      channel.addEventListener("bufferedamountlow", done, { once: true })
      channel.addEventListener("close", lost, { once: true }); channel.addEventListener("error", lost, { once: true })
      if (channel.readyState !== "open") lost()
      else if (channel.bufferedAmount <= FILE_LOW_WATER_BYTES) done()
    })
  }
  return {
    async offer() { const offer = await peer.createOffer(); await peer.setLocalDescription(offer); return offer.sdp! },
    async answer(sdp) { await peer.setRemoteDescription({ type: "answer", sdp }) },
    async candidate(value) { await peer.addIceCandidate({ candidate: value.candidate, sdpMid: value.sdpMid, sdpMLineIndex: value.sdpMlineIndex, usernameFragment: value.usernameFragment }) },
    async send(bytes) {
      const negotiated = peer.sctp?.maxMessageSize
      const size = negotiated && Number.isFinite(negotiated) ? Math.min(FILE_WIRE_CHUNK_BYTES, negotiated) : FILE_WIRE_CHUNK_BYTES
      for (let offset = 0; offset < bytes.length; offset += size) {
        await capacity(); channel.send(bytes.slice(offset, offset + size))
      }
    },
    async close() { closed = true; channel.close(); peer.close() },
  }
}

export function createBrowserFileEndpoint(central: CentralApi, target: MachineFileTarget): FilesRpcClient {
  return new FilesRpcClient(async (receive, failed) => {
    const stream = await getMachineMux(central).open(target, "files")
    if (!stream) return connectFilePeer(central, target, browserPeer, receive, failed)
    stream.onData = bytes => {
      if (typeof bytes === "string") { stream.close(new Error("Files require binary frames")); return }
      receive(bytes)
    }
    stream.onClose = error => failed(error ?? new Error("File stream closed"))
    return { send: bytes => stream.send(bytes), async close() { stream.close() } }
  })
}
