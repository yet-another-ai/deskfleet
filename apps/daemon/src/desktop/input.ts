import type { NativePeer, PeerEvent } from "@deskfleet/native"
import { DESKTOP_CLIPBOARD_CHANNEL, DESKTOP_POINTER_CHANNEL } from "@deskfleet/client/desktop-input"
import { desktopErrorReason } from "@deskfleet/protocol/control"

export const DESKTOP_INPUT_CHANNEL = "deskfleet-input"
/** Host-side leak-prevention backstop while a failed desktop peer drains its terminal error to the viewer. */
export const DESKTOP_ERROR_DRAIN_TIMEOUT_MS = 5_000
type DesktopPeer = Pick<NativePeer, "sendText" | "sendDesktopInput" | "setDesktopControl" | "setDesktopAudio">

/** Input belongs to a streaming peer and its selected display, never to signaling. */
export class DesktopInputChannel {
  #peer: DesktopPeer
  #authorizeStream: () => void
  #authorizeControl: () => void
  #started = false
  #enabled = false
  #audio = false
  #draining = false
  #open = false
  #closed = false
  #epoch = 0
  #motionSequence = 0
  #motion: { epoch: number; sequence: number; x: number; y: number } | null = null
  #motionScheduled = false
  #ordered = Promise.resolve()
  #queued = 0
  #clipboardQueue = Promise.resolve()
  #clipboardQueued = 0
  #clipboardSeen = 0
  #clipboardApplied = 0
  #clipboardFloor = 0
  #clipboardChanged = new Set<() => void>()

  constructor(peer: DesktopPeer, authorizeStream: () => void, authorizeControl: () => void) {
    this.#peer = peer
    this.#authorizeStream = authorizeStream
    this.#authorizeControl = authorizeControl
  }

  async started(control: boolean, audio = false): Promise<void> {
    if (this.#closed) throw new Error("Desktop input channel is closed")
    this.#authorizeStream()
    if (control) this.#authorizeControl()
    this.#started = true
    this.#enabled = control
    this.#audio = audio
    await this.#ready()
  }

  async #ready(): Promise<void> {
    if (this.#enabled && this.#open && !this.#closed) {
      this.#authorizeControl()
      await this.#peer.sendText(DESKTOP_INPUT_CHANNEL, JSON.stringify({ type: "ready" }))
    }
  }

  receive(event: PeerEvent): Promise<void> {
    if (this.#closed) return Promise.resolve()
    if (event.kind === "stateChanged" && event.state === "disconnected" && this.#enabled) {
      this.#motion = null
      return this.#enqueue(() => this.#peer.sendDesktopInput(JSON.stringify({ type: "releaseAll" })))
    }
    if (![DESKTOP_INPUT_CHANNEL, DESKTOP_POINTER_CHANNEL, DESKTOP_CLIPBOARD_CHANNEL].includes(event.label ?? "")) return Promise.resolve()
    if (event.kind === "dataChannelOpen" && event.label === DESKTOP_INPUT_CHANNEL) {
      this.#open = true
      return this.#ready()
    }
    if (event.kind !== "data") return Promise.resolve()
    return this.#receiveData(event)
  }

  async #receiveData(event: PeerEvent): Promise<void> {
    if (!event.isString || !event.data || event.data.length > 65_536) throw new Error("Invalid desktop input message")
    let message: Record<string, unknown>
    try {
      const parsed: unknown = JSON.parse(event.data.toString("utf8"))
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("Invalid desktop input message")
      message = parsed as Record<string, unknown>
    } catch (error) {
      if (event.data.length > 4096) throw new Error("Invalid desktop input message")
      throw error
    }
    if (event.label === DESKTOP_INPUT_CHANNEL && message.type === "configure") {
      if (event.data.length > 4096) throw new Error("Invalid desktop input message")
      return this.#enqueue(() => this.#configure(message))
    }
    this.#authorizeStream()
    if (!this.#enabled && this.#draining) {
      // Advance the reliable fence even for input drained after disabling control.
      if (event.label === DESKTOP_INPUT_CHANNEL && message.type === "input") {
        return this.#enqueue(async () => { this.#advance(message.epoch); this.#motion = null })
      }
      return
    }
    this.#authorizeControl()
    if (!this.#enabled) throw new Error("Desktop control is not enabled")
    if (event.label === DESKTOP_POINTER_CHANNEL) {
      if (event.data.length > 4096 || message.type !== "pointerMove"
        || !counter(message.epoch) || message.epoch > this.#epoch + 256
        || !counter(message.sequence) || !position(message)
        || Object.keys(message).some(key => !["type", "epoch", "sequence", "x", "y"].includes(key))) throw new Error("Invalid desktop pointer message")
      if (message.epoch < this.#epoch || message.sequence <= this.#motionSequence) return
      this.#motionSequence = message.sequence
      this.#motion = message as { epoch: number; sequence: number; x: number; y: number }
      if (this.#motionScheduled) return
      this.#motionScheduled = true
      return this.#enqueue(async () => {
        this.#motionScheduled = false
        await this.#flushMotion()
      })
    }
    if (event.label === DESKTOP_CLIPBOARD_CHANNEL) {
      if (message.type !== "clipboard" || !counter(message.sequence) || message.sequence <= this.#clipboardSeen
        || !counter(message.epoch) || message.epoch > this.#epoch + 256
        || message.sequence > this.#clipboardSeen + 1024 || typeof message.text !== "string"
        || Object.keys(message).some(key => !["type", "epoch", "sequence", "text"].includes(key))) throw new Error("Invalid desktop clipboard message")
      if (this.#clipboardQueued >= 2) throw new Error("Desktop clipboard queue is full")
      this.#clipboardSeen = message.sequence
      const sequence = message.sequence
      const epoch = message.epoch
      this.#clipboardQueued++
      const result = this.#clipboardQueue.then(async () => {
        if (this.#closed || !this.#enabled || epoch < this.#clipboardFloor) return
        try {
          await this.#inject({ type: "clipboard", text: message.text })
          this.#clipboardApplied = sequence
          for (const changed of this.#clipboardChanged) changed()
        } catch (error) {
          this.#authorizeStream()
          this.#authorizeControl()
          if (!this.#closed) await this.#peer.sendText(DESKTOP_INPUT_CHANNEL, JSON.stringify({
            type: "inputError", error: error instanceof Error ? error.message : String(error),
          }))
        }
      })
      this.#clipboardQueue = result.catch(() => {}).finally(() => { this.#clipboardQueued-- })
      return result
    }
    if (message.type !== "input" || !message.event || typeof message.event !== "object" || Array.isArray(message.event)
      || Object.keys(message).some(key => !["type", "epoch", "event", "pointer", "clipboard"].includes(key))) throw new Error("Invalid desktop input envelope")
    const input = message.event as Record<string, unknown>
    if (input.type === "pointerMove" || input.type === "clipboard" || input.type === "configure") throw new Error("Input is on the wrong desktop channel")
    if (message.pointer !== undefined && (input.type !== "wheel" || !position(message.pointer))) throw new Error("Invalid desktop pointer barrier")
    if (message.clipboard !== undefined && (!counter(message.clipboard) || input.type !== "key" || input.code !== "KeyV" || input.pressed !== true)) throw new Error("Invalid desktop clipboard barrier")
    return this.#enqueue(async () => {
      this.#advance(message.epoch)
      if (this.#motion && this.#motion.epoch < this.#epoch) this.#motion = null
      if (input.type === "releaseAll") this.#clipboardFloor = this.#epoch
      if (!this.#enabled && this.#draining) return
      try {
        if (event.data!.length > 4096) throw new Error("Invalid desktop input message")
        if (message.clipboard !== undefined) await this.#waitClipboard(message.clipboard as number)
        if (message.pointer) await this.#inject({ type: "pointerMove", x: (message.pointer as { x: number }).x, y: (message.pointer as { y: number }).y })
        // Recheck immediately before enqueueing KeyV: another clipboard may have
        // completed between the wait resolving and this continuation running.
        if (message.clipboard !== undefined && this.#clipboardApplied !== message.clipboard) throw new Error("Desktop clipboard changed before paste")
        await this.#inject(input)
      } catch (error) {
        // Authorization failures still escape and close the peer.
        this.#authorizeStream()
        this.#authorizeControl()
        if (!this.#closed) await this.#peer.sendText(DESKTOP_INPUT_CHANNEL, JSON.stringify({
          type: "inputError", error: error instanceof Error ? error.message : String(error),
        }))
      }
      await this.#flushMotion()
    })
  }

  #advance(epoch: unknown): void {
    if (!counter(epoch) || epoch !== this.#epoch + 1) throw new Error("Invalid desktop input epoch")
    this.#epoch = epoch
  }

  #enqueue(operation: () => Promise<void>): Promise<void> {
    if (this.#queued >= 256) return Promise.reject(new Error("Desktop input queue is full"))
    this.#queued++
    const result = this.#ordered.then(async () => { if (!this.#closed) await operation() })
    this.#ordered = result.catch(() => {}).finally(() => { this.#queued-- })
    return result
  }

  async #inject(message: Record<string, unknown>): Promise<void> {
    this.#authorizeStream()
    this.#authorizeControl()
    if (this.#closed || !this.#enabled) throw new Error("Desktop control is not enabled")
    await this.#peer.sendDesktopInput(JSON.stringify(message))
  }

  async #flushMotion(): Promise<void> {
    const motion = this.#motion
    if (!motion || motion.epoch !== this.#epoch || !this.#enabled || this.#closed) return
    this.#motion = null
    await this.#inject({ type: "pointerMove", x: motion.x, y: motion.y })
  }

  async #waitClipboard(sequence: number): Promise<void> {
    if (sequence > this.#clipboardSeen + 1024) throw new Error("Invalid desktop clipboard barrier")
    if (this.#clipboardApplied < sequence) {
      await new Promise<void>(resolve => {
        const done = () => { clearTimeout(timer); this.#clipboardChanged.delete(changed); resolve() }
        const changed = () => { if (this.#closed || this.#clipboardApplied >= sequence) done() }
        const timer = setTimeout(done, 3_000)
        this.#clipboardChanged.add(changed)
      })
    }
    if (this.#closed || this.#clipboardApplied !== sequence) throw new Error("Desktop clipboard did not arrive before paste")
  }

  async #configure(message: Record<string, unknown>): Promise<void> {
    const { requestId, audio, control } = message
    if (typeof requestId !== "number" || !Number.isSafeInteger(requestId) || requestId < 0) throw new Error("Invalid desktop configuration request ID")
    try {
      this.#authorizeStream()
      if (!this.#started) throw new Error("Desktop stream has not started")
      if (typeof audio !== "boolean" || typeof control !== "boolean") throw new Error("Invalid desktop configuration")
      if (control) this.#authorizeControl()
      await this.#peer.setDesktopAudio(audio)
      this.#audio = audio
      this.#authorizeStream()
      if (control) this.#authorizeControl()
      if (control !== this.#enabled) {
        // Native disabling removes the worker even if joining its cleanup fails.
        if (!control) { this.#enabled = false; this.#draining = true; this.#motion = null; this.#clipboardFloor = this.#epoch + 1 }
        await this.#peer.setDesktopControl(control)
        this.#enabled = control
        this.#draining = !control
      }
    } catch (error) {
      const reason = desktopErrorReason(error)
      if (!this.#closed) await this.#peer.sendText(DESKTOP_INPUT_CHANNEL, JSON.stringify({
        type: "configurationError", requestId, control: this.#enabled, audio: this.#audio,
        error: error instanceof Error ? error.message : String(error), ...(reason ? { reason } : {}),
      }))
      return
    }
    if (!this.#closed) await this.#peer.sendText(DESKTOP_INPUT_CHANNEL, JSON.stringify({
      type: "configured", requestId, control: this.#enabled, audio: this.#audio,
    }))
  }

  /** Deliver a terminal desktop error on the ordered input channel before peer teardown. */
  async reportError(error: string, reason?: string): Promise<boolean> {
    if (!this.#open || this.#closed) return false
    try {
      await this.#peer.sendText(DESKTOP_INPUT_CHANNEL, JSON.stringify({
        type: "error", error, ...(reason ? { reason } : {}),
      }))
      return true
    } catch {
      // Teardown may already have closed the input channel.
      return false
    }
  }

  close(): void {
    this.#closed = true
    this.#motion = null
    for (const changed of this.#clipboardChanged) changed()
  }
}

function counter(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
}

function position(value: unknown): value is Record<string, unknown> & { x: number; y: number } {
  if (!value || typeof value !== "object") return false
  const { x, y } = value as { x: unknown; y: unknown }
  return typeof x === "number" && typeof y === "number" && Number.isFinite(x) && Number.isFinite(y)
    && x >= 0 && x <= 1 && y >= 0 && y <= 1
}
