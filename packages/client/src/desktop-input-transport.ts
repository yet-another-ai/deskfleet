import { encodeDesktopInput, type DesktopInputPacket, type DesktopInputProtocol } from "@deskfleet/protocol/desktop-input"
import {
  DESKTOP_CLIPBOARD_CHANNEL, DESKTOP_INPUT_CHANNEL, DESKTOP_POINTER_CHANNEL, MAX_DESKTOP_CLIPBOARD_BYTES,
  MAX_DESKTOP_TEXT_BYTES, type DesktopInputMessage,
} from "./desktop-input.ts"

type Position = { x: number; y: number }
type Payload = string | Uint8Array
type Channel = Pick<RTCDataChannel, "readyState" | "bufferedAmount"> & { send(data: Payload): void }
type PendingClipboard = { sequence: number; data: Payload; pinned: boolean }
type EncodedInput = { label: string; data: Payload; byteLength: number; clipboardSequence?: number }
const MAX_PINNED_CLIPBOARDS = 16
const MAX_BUFFERED_BYTES = 64 * 1024
const utf8 = new TextEncoder()

function checkedPayload(label: string, data: Payload): EncodedInput {
  const byteLength = typeof data === "string" ? utf8.encode(data).byteLength : data.byteLength
  if (byteLength > MAX_BUFFERED_BYTES) throw new RangeError("Desktop input message exceeds the data channel size limit")
  return { label, data, byteLength }
}

/** Per-peer counters fence disposable movement across reliable input barriers. */
export class DesktopInputEncoder {
  #epoch = 0
  #motion = 0
  #clipboard = 0
  #pasteClipboard = 0
  #position: Position | undefined
  #keys = new Set<string>()

  pasteReference(event: DesktopInputMessage): number | undefined {
    return event.type === "key" && event.code === "KeyV" && event.pressed && this.#pasteClipboard
      && ["ControlLeft", "ControlRight", "MetaLeft", "MetaRight"].some(code => this.#keys.has(code))
      ? this.#pasteClipboard : undefined
  }

  encode(event: DesktopInputMessage, protocol: DesktopInputProtocol = "json-split"): EncodedInput {
    if (event.type === "clipboard" && (!event.text || utf8.encode(event.text).length > MAX_DESKTOP_CLIPBOARD_BYTES)) {
      throw new RangeError("Desktop clipboard text is empty or exceeds the size limit")
    }
    if (event.type === "text") {
      if (protocol !== "protobuf-v1") {
        throw new RangeError("Direct text injection requires protobuf-v1 desktop input")
      }
      if (!event.text || event.text.includes("\0") || utf8.encode(event.text).length > MAX_DESKTOP_TEXT_BYTES) {
        throw new RangeError("Desktop text input is empty, contains NUL, or exceeds the size limit")
      }
    }
    if (protocol === "json-single") return checkedPayload(DESKTOP_INPUT_CHANNEL, JSON.stringify(event))
    let label: string = DESKTOP_INPUT_CHANNEL
    let packet: DesktopInputPacket
    if (event.type === "pointerMove") {
      this.#position = { x: event.x, y: event.y }
      label = DESKTOP_POINTER_CHANNEL
      packet = { ...event, epoch: this.#epoch, sequence: ++this.#motion }
    } else if (event.type === "clipboard") {
      label = DESKTOP_CLIPBOARD_CHANNEL
      packet = { ...event, epoch: this.#epoch, sequence: this.#clipboard + 1 }
    } else {
      const clipboard = this.pasteReference(event)
      packet = {
        type: "input", epoch: this.#epoch + 1, event,
        ...(event.type === "wheel" && this.#position ? { pointer: this.#position } : {}),
        ...(clipboard === undefined ? {} : { clipboard }),
      }
    }
    const encoded = checkedPayload(label, protocol === "protobuf-v1" ? encodeDesktopInput(packet) : JSON.stringify(packet))
    if (label === DESKTOP_CLIPBOARD_CHANNEL) {
      this.#pasteClipboard = ++this.#clipboard
      encoded.clipboardSequence = this.#clipboard
    } else if (label === DESKTOP_INPUT_CHANNEL) {
      this.#epoch++
      if (event.type === "releaseAll") { this.#position = undefined; this.#keys.clear(); this.#pasteClipboard = 0 }
      else if (event.type === "pointerButton") this.#position = { x: event.x, y: event.y }
      else if (event.type === "key") { if (event.pressed) this.#keys.add(event.code); else this.#keys.delete(event.code) }
    }
    return encoded
  }
}

/** Paste references pin a bounded clipboard FIFO; movement and unreferenced copies stay latest-only. */
export class DesktopInputSender {
  #encoder = new DesktopInputEncoder()
  #motion: Payload | undefined
  #clipboard: PendingClipboard[] = []
  #channels: ReadonlyMap<string, Channel>
  readonly #protocol: DesktopInputProtocol
  constructor(channels: ReadonlyMap<string, Channel>, protocol: DesktopInputProtocol = "json-split") {
    this.#channels = channels
    this.#protocol = protocol
  }

  send(event: DesktopInputMessage): boolean {
    if (event.type === "text" && this.#protocol !== "protobuf-v1") return false
    const reference = this.#encoder.pasteReference(event)
    const referencedClipboard = reference === undefined ? undefined : this.#clipboard.find(update => update.sequence === reference)
    if (referencedClipboard && !referencedClipboard.pinned && this.#clipboard.filter(update => update.pinned).length >= MAX_PINNED_CLIPBOARDS) {
      // Reject only this paste before the encoder consumes its reliable epoch.
      throw new RangeError("Too many pending clipboard pastes. Wait for the clipboard transfer and try again.")
    }
    const { label, data, byteLength, clipboardSequence } = this.#encoder.encode(event, this.#protocol)
    const channel = this.#channels.get(label)
    if (!channel) return false
    if (label === DESKTOP_POINTER_CHANNEL) {
      this.#motion = data
      this.flush(label)
      return true
    }
    if (label === DESKTOP_CLIPBOARD_CHANNEL) {
      this.#clipboard = this.#clipboard.filter(update => update.pinned)
      this.#clipboard.push({ sequence: clipboardSequence!, data, pinned: false })
      this.flush(label)
      return true
    }
    if (channel.readyState !== "open") return false
    if (channel.bufferedAmount + byteLength > MAX_BUFFERED_BYTES) throw new Error("Desktop input could not keep up. Reconnect to continue.")
    channel.send(data)
    if (referencedClipboard) referencedClipboard.pinned = true
    this.#motion = undefined
    if (event.type === "releaseAll") this.#clipboard = this.#clipboard.filter(update => update.pinned)
    return true
  }

  flush(label: string): void {
    const channel = this.#channels.get(label)
    if (channel?.readyState !== "open") return
    if (label === DESKTOP_POINTER_CHANNEL) {
      if (this.#motion && channel.bufferedAmount === 0) {
        channel.send(this.#motion)
        this.#motion = undefined
      }
    } else if (label === DESKTOP_CLIPBOARD_CHANNEL) {
      while (this.#clipboard.length && channel.bufferedAmount === 0) {
        channel.send(this.#clipboard[0]!.data)
        this.#clipboard.shift()
      }
    }
  }

  clear(): void { this.#motion = undefined; this.#clipboard = []; this.#encoder = new DesktopInputEncoder() }
}
