import {
  DESKTOP_CLIPBOARD_CHANNEL, DESKTOP_INPUT_CHANNEL, DESKTOP_POINTER_CHANNEL,
  type DesktopInputMessage,
} from "./desktop-input.ts"

type Position = { x: number; y: number }
type Channel = Pick<RTCDataChannel, "readyState" | "bufferedAmount"> & { send(text: string): void }
type PendingClipboard = { sequence: number; text: string; pinned: boolean }
const MAX_PINNED_CLIPBOARDS = 16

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

  encode(event: DesktopInputMessage): { label: string; text: string; clipboardSequence?: number } {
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
      const clipboard = this.pasteReference(event)
      packet = {
        type: "input", epoch: this.#epoch + 1, event,
        ...(event.type === "wheel" && this.#position ? { pointer: this.#position } : {}),
        ...(clipboard === undefined ? {} : { clipboard }),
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
    return { label, text, ...(label === DESKTOP_CLIPBOARD_CHANNEL ? { clipboardSequence: this.#clipboard } : {}) }
  }
}

/** Paste references pin a bounded clipboard FIFO; movement and unreferenced copies stay latest-only. */
export class DesktopInputSender {
  #encoder = new DesktopInputEncoder()
  #motion: string | undefined
  #clipboard: PendingClipboard[] = []
  #channels: ReadonlyMap<string, Channel>
  constructor(channels: ReadonlyMap<string, Channel>) { this.#channels = channels }

  send(event: DesktopInputMessage): boolean {
    const reference = this.#encoder.pasteReference(event)
    const referencedClipboard = reference === undefined ? undefined : this.#clipboard.find(update => update.sequence === reference)
    if (referencedClipboard && !referencedClipboard.pinned && this.#clipboard.filter(update => update.pinned).length >= MAX_PINNED_CLIPBOARDS) {
      // Reject only this paste before the encoder consumes its reliable epoch.
      throw new RangeError("Too many pending clipboard pastes. Wait for the clipboard transfer and try again.")
    }
    const { label, text, clipboardSequence } = this.#encoder.encode(event)
    const channel = this.#channels.get(label)
    if (!channel) return false
    if (label === DESKTOP_POINTER_CHANNEL) {
      this.#motion = text
      this.flush(label)
      return true
    }
    if (label === DESKTOP_CLIPBOARD_CHANNEL) {
      this.#clipboard = this.#clipboard.filter(update => update.pinned)
      this.#clipboard.push({ sequence: clipboardSequence!, text, pinned: false })
      this.flush(label)
      return true
    }
    if (channel.readyState !== "open") return false
    if (channel.bufferedAmount + new TextEncoder().encode(text).byteLength > 64 * 1024) throw new Error("Desktop input could not keep up. Reconnect to continue.")
    channel.send(text)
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
        channel.send(this.#clipboard[0]!.text)
        this.#clipboard.shift()
      }
    }
  }

  clear(): void { this.#motion = undefined; this.#clipboard = []; this.#encoder = new DesktopInputEncoder() }
}
