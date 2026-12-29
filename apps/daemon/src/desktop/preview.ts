import { createDesktopPreview, type DesktopPreview } from "@deskfleet/native"
import type { MuxStream } from "@deskfleet/client/mux/connection"
import type { MuxHandler } from "../peers/authorized-mux.ts"
import { object, uint } from "../control/validation.ts"
import type { DesktopPermissions } from "./permissions.ts"

export type PreviewPermissions = Pick<DesktopPermissions, "state" | "onChange">

function captureDenied(state?: PreviewPermissions["state"]): boolean {
  const status = state?.screenCapturePermission.status
  return status === "denied" || status === "error"
}

interface DisplayCapture {
  id: number
  source: DesktopPreview
  subscribers: Map<MuxStream, () => void>
  frame?: Buffer
  revision: number
}

/** One registration owns the latest JPEG for each display while it has subscribers. */
export class DesktopPreviews {
  readonly #displays = new Map<number, DisplayCapture>()
  readonly #create: typeof createDesktopPreview
  readonly #permissions?: PreviewPermissions

  constructor(permissions?: PreviewPermissions, create = createDesktopPreview) {
    this.#create = create
    this.#permissions = permissions
  }

  open(stream: MuxStream): MuxHandler {
    // A Mux grant can outlive the OS permission under which it was issued.
    if (captureDenied(this.#permissions?.state)) throw new Error("Screen capture permission denied")
    const unsubscribe = this.#permissions?.onChange(state => {
      if (captureDenied(state)) stream.close(new Error("Screen capture permission denied"))
    })
    let display: DisplayCapture | undefined
    let sent = 0
    let awaitingNext = false
    let sending = false
    let cooldown: ReturnType<typeof setTimeout> | undefined

    // Mux send completion only acknowledges transport capacity. Wait for the
    // viewer to consume the image before sampling the latest revision again.
    const deliver = () => {
      if (!display?.frame || sent === display.revision || sending || awaitingNext || cooldown || stream.state !== "open") return
      sent = display.revision
      sending = awaitingNext = true
      cooldown = setTimeout(() => { cooldown = undefined; deliver() }, 1_000)
      void stream.send(display.frame, "bulk").then(
        () => { sending = false; deliver() },
        error => stream.close(error instanceof Error ? error : new Error(String(error))),
      )
    }

    return {
      receive: data => {
        if (display) {
          if (data !== "next" || !awaitingNext) throw new Error("Unexpected desktop preview acknowledgement")
          awaitingNext = false
        } else {
          if (typeof data !== "string") throw new Error("Expected a desktop preview subscription")
          const { displayId } = object(JSON.parse(data))
          uint(displayId, "display ID")
          display = this.#subscribe(displayId as number, stream, deliver)
        }
        deliver()
      },
      close: () => {
        unsubscribe?.()
        clearTimeout(cooldown)
        if (!display || !display.subscribers.delete(stream) || display.subscribers.size) return
        if (this.#displays.get(display.id) === display) this.#displays.delete(display.id)
        return display.source.stop()
      },
    }
  }

  #subscribe(id: number, stream: MuxStream, deliver: () => void): DisplayCapture {
    let display = this.#displays.get(id)
    if (!display) {
      display = { id, source: this.#create(id), subscribers: new Map(), revision: 0 }
      this.#displays.set(id, display)
    }
    display.subscribers.set(stream, deliver)
    if (display.subscribers.size === 1) void this.#read(display)
    return display
  }

  async #read(display: DisplayCapture): Promise<void> {
    try {
      while (display.subscribers.size) {
        const frame = await display.source.nextFrame()
        if (!display.subscribers.size) return
        if (!frame) throw new Error("Desktop preview capture stopped")
        display.frame = frame
        display.revision++
        for (const deliver of display.subscribers.values()) deliver()
      }
    } catch (error) {
      // Stream cleanup runs asynchronously. A new viewer must not attach to
      // the failed source or receive its last image during that interval.
      if (this.#displays.get(display.id) === display) this.#displays.delete(display.id)
      const failure = error instanceof Error ? error : new Error(String(error))
      for (const stream of display.subscribers.keys()) stream.close(failure)
    }
  }
}
