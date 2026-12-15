import {
  DESKTOP_CLIPBOARD_CHANNEL, DESKTOP_INPUT_CHANNEL, DESKTOP_POINTER_CHANNEL,
  type DesktopInputMessage,
} from "./desktop-input.ts"

type Position = { x: number; y: number }
type Channel = Pick<RTCDataChannel, "readyState" | "bufferedAmount" | "send">

/** Per-peer counters fence disposable movement across reliable input barriers. */
export class DesktopInputEncoder {
  #epoch = 0
  #motion = 0
  #clipboard = 0
  #pasteClipboard = 0
  #position: Position | undefined
  #keys = new Set<string>()

  encode(event: DesktopInputMessage): { label: string; text: string } {
    let label: string = DESKTOP_INPUT_CHANNEL
    let packet: unknown
    if (event.type === "pointerMove") {
      this.#position = { x: event.x, y: event.y }
      label = DESKTOP_POINTER_CHANNEL
      packet = { ...event, epoch: this.#epoch, sequence: ++this.#motion }
    } else if (event.type === "clipboard") {
      label = DESKTOP_CLIPBOARD_CHANNEL
      packet = { ...event, epoch: this.#epoch, sequence: this.#clipboard + 1 }
    } else {
      packet = {
        type: "input", epoch: this.#epoch + 1, event,
        ...(event.type === "wheel" && this.#position ? { pointer: this.#position } : {}),
        ...(event.type === "key" && event.code === "KeyV" && event.pressed && this.#pasteClipboard && ["ControlLeft", "ControlRight", "MetaLeft", "MetaRight"].some(code => this.#keys.has(code)) ? { clipboard: this.#pasteClipboard } : {}),
      }
    }
    const text = JSON.stringify(packet)
    if (new TextEncoder().encode(text).byteLength > 65_536) throw new RangeError("Desktop input message exceeds the data channel size limit")
    if (label === DESKTOP_CLIPBOARD_CHANNEL) this.#pasteClipboard = ++this.#clipboard
    else if (label === DESKTOP_INPUT_CHANNEL) {
      this.#epoch++
      if (event.type === "releaseAll") { this.#position = undefined; this.#keys.clear(); this.#pasteClipboard = 0 }
      else if (event.type === "pointerButton") this.#position = { x: event.x, y: event.y }
      else if (event.type === "key") { if (event.pressed) this.#keys.add(event.code); else this.#keys.delete(event.code) }
    }
    return { label, text }
  }
}

/** At most one unsent update per disposable lane; ordered input never waits behind movement. */
export class DesktopInputSender {
  #encoder = new DesktopInputEncoder()
  #pending = new Map<string, string>()
  #channels: ReadonlyMap<string, Channel>
  constructor(channels: ReadonlyMap<string, Channel>) { this.#channels = channels }

  send(event: DesktopInputMessage): boolean {
    const { label, text } = this.#encoder.encode(event)
    const channel = this.#channels.get(label)
    if (!channel) return false
    if (label !== DESKTOP_INPUT_CHANNEL) {
      this.#pending.set(label, text)
      this.flush(label)
      return true
    }
    this.#pending.delete(DESKTOP_POINTER_CHANNEL)
    if (event.type === "releaseAll") this.#pending.delete(DESKTOP_CLIPBOARD_CHANNEL)
    if (channel.readyState !== "open") return false
    if (channel.bufferedAmount + new TextEncoder().encode(text).byteLength > 64 * 1024) throw new Error("Desktop input could not keep up. Reconnect to continue.")
    channel.send(text)
    return true
  }

  flush(label: string): void {
    const channel = this.#channels.get(label)
    const text = this.#pending.get(label)
    if (!text || channel?.readyState !== "open" || channel.bufferedAmount !== 0) return
    channel.send(text)
    this.#pending.delete(label)
  }

  clear(): void { this.#pending.clear() }
}
