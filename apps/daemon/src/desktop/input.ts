import type { NativePeer, PeerEvent } from "@deskfleet/native"
import { DESKTOP_CLIPBOARD_CHANNEL, DESKTOP_POINTER_CHANNEL } from "@deskfleet/client/desktop-input"
import { desktopErrorReason } from "@deskfleet/protocol/control"
import { decodeDesktopInput, DesktopInputUnavailableError, type DesktopInputProtocol } from "@deskfleet/protocol/desktop-input"

export const DESKTOP_INPUT_CHANNEL = "deskfleet-input"
/** Host-side leak-prevention backstop while a failed desktop peer drains its terminal error to the viewer. */
export const DESKTOP_ERROR_DRAIN_TIMEOUT_MS = 5_000
type DesktopPeer = Pick<NativePeer, "sendText" | "sendDesktopInput" | "setDesktopControl" | "setDesktopAudio" | "selectDesktopInputChannels">
const MAX_PENDING_ACTIONS = 256
type ClipboardUpdate = { sequence: number; text: string }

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
  // A copy made after an action may arrive before that action. Keep at most
  // one value per epoch, bounded by the same lookahead as reliable input.
  #futureClipboards = new Map<number, ClipboardUpdate>()
  #pendingClipboard: ClipboardUpdate | undefined
  #writingClipboard = false
  #clipboardSeen = 0
  #clipboardApplied = 0
  #updateFloor = 0
  // A reconnect admits ordered actions behind the release. Independent
  // updates stay blocked until the release actually finishes.
  #outage: { reconnected: boolean } | undefined
  #resetRequested = false
  #clipboardChanged = new Set<() => void>()
  #onControlChanged: () => void
  #protocol: DesktopInputProtocol | "none" | undefined

  constructor(peer: DesktopPeer, authorizeStream: () => void, authorizeControl: () => void,
    onControlChanged: () => void = () => {}, protocol?: DesktopInputProtocol | "none") {
    this.#peer = peer
    this.#authorizeStream = authorizeStream
    this.#authorizeControl = authorizeControl
    this.#onControlChanged = onControlChanged
    this.#protocol = protocol
    if (protocol && protocol !== "none") peer.selectDesktopInputChannels(protocol !== "json-single")
  }

  assertControlSupported(): void {
    if (this.#protocol === "none") throw new DesktopInputUnavailableError()
  }

  // Pre-negotiation viewers share the same ready/configure handshake. A split
  // channel or the first validated message shape identifies their JSON dialect.
  #identifyLegacy(profile: "json-single" | "json-split"): void {
    if (this.#protocol) return
    this.#protocol = profile
    this.#peer.selectDesktopInputChannels(profile === "json-split")
  }

  /** Whether this desktop session is actively forwarding keyboard and pointer input. */
  get controlling(): boolean {
    return this.#started && this.#enabled && !this.#draining && !this.#closed
  }

  async started(control: boolean, audio = false): Promise<void> {
    if (this.#closed) throw new Error("Desktop input channel is closed")
    if (control) this.assertControlSupported()
    this.#authorizeStream()
    if (control) this.#authorizeControl()
    const wasControlling = this.controlling
    this.#started = true
    this.#enabled = control
    this.#audio = audio
    if (this.controlling !== wasControlling) this.#onControlChanged()
    try {
      await this.#ready()
    } catch (error) {
      if (this.controlling !== wasControlling) this.#onControlChanged()
      throw error
    }
  }

  async #ready(): Promise<void> {
    if (this.#enabled && this.#open && !this.#closed) {
      this.#authorizeControl()
      await this.#peer.sendText(DESKTOP_INPUT_CHANNEL, JSON.stringify({ type: "ready" }))
      await this.#requestReset()
    }
  }

  receive(event: PeerEvent): Promise<void> {
    if (this.#closed) return Promise.resolve()
    if (event.kind === "stateChanged" && event.state === "disconnected" && this.#enabled) {
      this.#outage = { reconnected: false }
      this.#cancelUpdates()
      return this.#enqueue(async () => {
        // Earlier actions may have finished while this release was queued.
        this.#cancelUpdates()
        if (this.#enabled) await this.#peer.sendDesktopInput(JSON.stringify({ type: "releaseAll" }))
      })
    }
    if (event.kind === "stateChanged" && event.state === "connected" && this.#outage && !this.#outage.reconnected) {
      const outage = this.#outage
      outage.reconnected = true
      return this.#enqueue(async () => {
        if (this.#outage !== outage) return
        this.#outage = undefined
        await this.#requestReset()
      })
    }
    if (![DESKTOP_INPUT_CHANNEL, DESKTOP_POINTER_CHANNEL, DESKTOP_CLIPBOARD_CHANNEL].includes(event.label ?? "")) return Promise.resolve()
    if (event.kind === "dataChannelOpen" && event.label !== DESKTOP_INPUT_CHANNEL) {
      this.#identifyLegacy("json-split")
      return this.#requestReset()
    }
    if (event.kind === "dataChannelOpen" && event.label === DESKTOP_INPUT_CHANNEL) {
      this.#open = true
      return this.#ready()
    }
    if (event.kind !== "data") return Promise.resolve()
    return this.#receiveData(event)
  }

  async #receiveData(event: PeerEvent): Promise<void> {
    if (!event.data || event.data.length > 65_536) throw new Error("Invalid desktop input message")
    let message: Record<string, unknown>
    if (!event.isString) {
      if (event.isString !== false || this.#protocol !== "protobuf-v1") throw new Error("Invalid desktop input encoding")
      message = decodeDesktopInput(event.data)
    } else {
      message = parseInput(event.data)
    }
    if (event.label === DESKTOP_INPUT_CHANNEL && message.type === "configure") {
      if (event.data.length > 4096) throw new Error("Invalid desktop input message")
      return this.#enqueue(() => this.#configure(message))
    }
    this.#authorizeStream()
    this.assertControlSupported()
    if (event.isString && this.#protocol === "protobuf-v1") throw new Error("Expected binary desktop input")
    if (event.label !== DESKTOP_INPUT_CHANNEL || message.type === "input") this.#identifyLegacy("json-split")
    else if (singleEvents.has(message.type)) this.#identifyLegacy("json-single")
    // Both released native viewers send a release immediately before their
    // first configure(control=true). No worker exists yet. Consume only the
    // ordered fence, without granting control or forwarding an OS event.
    if (this.#started && !this.#enabled && !this.#draining && event.label === DESKTOP_INPUT_CHANNEL
      && event.isString && event.data.length <= 4096) {
      this.#authorizeControl()
      if (this.#protocol === "json-single" && message.type === "releaseAll") return
      if (this.#protocol === "json-split" && message.type === "input"
        && (message.event as { type?: unknown } | undefined)?.type === "releaseAll") {
        return this.#enqueue(async () => { this.#epoch = this.#nextEpoch(message.epoch) })
      }
    }
    if (this.#protocol === "json-single") {
      if (event.label !== DESKTOP_INPUT_CHANNEL || !singleEvents.has(message.type)) throw new Error("Invalid single-channel desktop input")
      if (!this.#enabled && this.#draining) return
      this.#authorizeControl()
      if (!this.#enabled) throw new Error("Desktop control is not enabled")
      const disconnected = this.#outage?.reconnected === false
      return this.#enqueue(async () => {
        if (disconnected || !this.#enabled) return
        try {
          if (message.type !== "clipboard" && event.data!.length > 4096) throw new Error("Invalid desktop input message")
          await this.#inject(message)
        } catch (error) {
          await this.#inputError(error)
        }
      })
    }
    // Discard updates while disabled. Ordered events still need to advance the
    // same epoch fence below, even if a configure call is already in flight.
    const draining = !this.#enabled && this.#draining
    if (draining) {
      if (event.label !== DESKTOP_INPUT_CHANNEL) return
    } else {
      this.#authorizeControl()
      if (!this.#enabled) throw new Error("Desktop control is not enabled")
    }
    if (event.label === DESKTOP_POINTER_CHANNEL) {
      if (event.data.length > 4096 || message.type !== "pointerMove"
        || !counter(message.epoch) || message.epoch > this.#epoch + MAX_PENDING_ACTIONS
        || !counter(message.sequence) || !position(message)
        || Object.keys(message).some(key => !["type", "epoch", "sequence", "x", "y"].includes(key))) throw new Error("Invalid desktop pointer message")
      if (this.#outage || message.epoch < this.#updateFloor || message.epoch < this.#epoch || message.sequence <= this.#motionSequence) return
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
        || !counter(message.epoch) || message.epoch > this.#epoch + MAX_PENDING_ACTIONS
        || typeof message.text !== "string"
        || Object.keys(message).some(key => !["type", "epoch", "sequence", "text"].includes(key))) throw new Error("Invalid desktop clipboard message")
      this.#clipboardSeen = message.sequence
      if (this.#outage || message.epoch < this.#updateFloor) return
      const update = { sequence: message.sequence, text: message.text }
      if (message.epoch > this.#epoch) {
        this.#futureClipboards.set(message.epoch, update)
        return
      }
      this.#pendingClipboard = update
      return this.#flushClipboard()
    }
    if (message.type !== "input" || !message.event || typeof message.event !== "object" || Array.isArray(message.event)
      || Object.keys(message).some(key => !["type", "epoch", "event", "pointer", "clipboard"].includes(key))) throw new Error("Invalid desktop input envelope")
    const input = message.event as Record<string, unknown>
    if (input.type === "pointerMove" || input.type === "clipboard" || input.type === "configure") throw new Error("Input is on the wrong desktop channel")
    if (message.pointer !== undefined && (input.type !== "wheel" || !position(message.pointer))) throw new Error("Invalid desktop pointer barrier")
    if (message.clipboard !== undefined && (!counter(message.clipboard) || input.type !== "key" || input.code !== "KeyV" || input.pressed !== true)) throw new Error("Invalid desktop clipboard barrier")
    // Reconnection may already have been reported by the time ordered work runs.
    const disconnected = this.#outage?.reconnected === false
    await this.#enqueue(async () => {
      const next = this.#nextEpoch(message.epoch)
      if (disconnected) {
        this.#epoch = next
        this.#cancelUpdates()
        return
      }
      if (this.#motion && this.#motion.epoch < next) this.#motion = null
      if (input.type === "releaseAll") {
        this.#resetRequested = false
        this.#discardUpdatesBefore(next)
      } else if (draining || this.#draining || this.#epoch < this.#updateFloor) {
        // Only an ordered release can reopen the update channels. A delayed
        // key may still be on its way when the host asks for a reset.
        this.#discardUpdatesBefore(next + 1)
        this.#futureClipboards.delete(next)
      }
      try {
        if (draining || !this.#enabled) {
          // Re-enable may have completed ahead of this drained action. Its
          // acknowledgement could not yet see the new update fence.
          await this.#requestReset()
          return
        }
        if (event.data!.length > 4096) throw new Error("Invalid desktop input message")
        if (message.clipboard !== undefined) await this.#waitClipboard(message.clipboard as number)
        if (message.pointer) await this.#inject({ type: "pointerMove", x: (message.pointer as { x: number }).x, y: (message.pointer as { y: number }).y })
        // Recheck immediately before enqueueing KeyV: another clipboard may have
        // completed between the wait resolving and this continuation running.
        if (message.clipboard !== undefined && this.#clipboardApplied !== message.clipboard) throw new Error("Desktop clipboard changed before paste")
        await this.#inject(input)
      } catch (error) {
        if (message.clipboard !== undefined && this.#epoch < this.#updateFloor) return
        await this.#inputError(error)
      } finally {
        // A paste owns the current clipboard through completion of KeyV.
        this.#epoch = next
        const update = this.#futureClipboards.get(next)
        if (update && (!this.#pendingClipboard || update.sequence > this.#pendingClipboard.sequence)) {
          this.#pendingClipboard = update
        }
        this.#futureClipboards.delete(next)
      }
      await this.#flushMotion()
    })
    // Outside #ordered so a slow OS clipboard never blocks ordinary actions.
    await this.#flushClipboard()
  }

  async #inputError(error: unknown): Promise<void> {
    // Authorization failures still escape and close the peer.
    this.#authorizeStream()
    this.#authorizeControl()
    if (!this.#closed) await this.#peer.sendText(DESKTOP_INPUT_CHANNEL, JSON.stringify({
      type: "inputError", error: error instanceof Error ? error.message : String(error),
    }))
  }

  #nextEpoch(epoch: unknown): number {
    if (!counter(epoch) || epoch !== this.#epoch + 1) throw new Error("Invalid desktop input epoch")
    return epoch
  }

  #enqueue(operation: () => Promise<void>): Promise<void> {
    if (this.#queued >= MAX_PENDING_ACTIONS) return Promise.reject(new Error("Desktop input queue is full"))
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
    if (!motion || motion.epoch !== this.#epoch || motion.epoch < this.#updateFloor || this.#outage || !this.#enabled || this.#closed) return
    this.#motion = null
    await this.#inject({ type: "pointerMove", x: motion.x, y: motion.y })
  }

  #cancelUpdates(): void {
    this.#resetRequested = false
    this.#motion = null
    this.#futureClipboards.clear()
    this.#discardUpdatesBefore(this.#epoch + 1)
  }

  #discardUpdatesBefore(epoch: number): void {
    this.#updateFloor = Math.max(this.#updateFloor, epoch)
    if (this.#motion && this.#motion.epoch < this.#updateFloor) this.#motion = null
    this.#pendingClipboard = undefined
    this.#clipboardApplied = 0
    for (const changed of this.#clipboardChanged) changed()
  }

  async #requestReset(): Promise<void> {
    if (this.#protocol !== "protobuf-v1" && this.#protocol !== "json-split") return
    // Only the sender can advance the wire epoch. Ask it for an ordered
    // release even when the viewer never observed the host's disconnect.
    if (!this.#enabled || !this.#open || this.#closed || this.#outage) return
    if (this.#resetRequested || this.#epoch >= this.#updateFloor) return
    this.#authorizeStream()
    this.#authorizeControl()
    this.#resetRequested = true
    await this.#peer.sendText(DESKTOP_INPUT_CHANNEL, JSON.stringify({ type: "resetInput" }))
  }

  async #flushClipboard(): Promise<void> {
    if (this.#writingClipboard) return
    this.#writingClipboard = true
    try {
      while (this.#enabled && !this.#closed && !this.#outage) {
        const update = this.#pendingClipboard
        if (!update) return
        this.#pendingClipboard = undefined
        const floor = this.#updateFloor
        try {
          await this.#inject({ type: "clipboard", text: update.text })
          if (floor !== this.#updateFloor || this.#closed || !this.#enabled) continue
          this.#clipboardApplied = update.sequence
          for (const changed of this.#clipboardChanged) changed()
        } catch (error) {
          await this.#inputError(error)
        }
      }
    } finally {
      this.#writingClipboard = false
    }
  }

  async #waitClipboard(sequence: number): Promise<void> {
    if (sequence === 0 || this.#epoch < this.#updateFloor) throw new Error("Invalid desktop clipboard barrier")
    if (this.#clipboardApplied < sequence) {
      await new Promise<void>(resolve => {
        const done = () => { clearTimeout(timer); this.#clipboardChanged.delete(changed); resolve() }
        const changed = () => { if (this.#closed || this.#epoch < this.#updateFloor || this.#clipboardApplied >= sequence) done() }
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
      if (control) { this.assertControlSupported(); this.#authorizeControl() }
      else {
        // The viewer drops deferred resets when the user turns control off,
        // even if a native settings operation subsequently fails.
        this.#resetRequested = false
      }
      await this.#peer.setDesktopAudio(audio)
      this.#audio = audio
      this.#authorizeStream()
      if (control) this.#authorizeControl()
      if (control !== this.#enabled) {
        const wasControlling = this.controlling
        // Native disabling removes the worker even if joining its cleanup fails.
        if (!control) {
          this.#enabled = false
          this.#draining = true
          this.#cancelUpdates()
        }
        await this.#peer.setDesktopControl(control)
        this.#enabled = control
        this.#draining = !control
        if (this.controlling !== wasControlling) this.#onControlChanged()
      }
    } catch (error) {
      this.#onControlChanged()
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
    if (control) await this.#requestReset()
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
    if (this.#closed) return
    this.#closed = true
    this.#onControlChanged()
    this.#cancelUpdates()
  }
}

const singleEvents = new Set<unknown>(["key", "pointerButton", "pointerMove", "wheel", "secureAttention", "clipboard", "releaseAll"])

function parseInput(data: Buffer): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(data.toString("utf8"))
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("Invalid desktop input message")
    return parsed as Record<string, unknown>
  } catch (error) {
    if (data.length > 4096) throw new Error("Invalid desktop input message")
    throw error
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
