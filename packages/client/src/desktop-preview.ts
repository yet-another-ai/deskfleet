import { DataChannelErrorEvent, type DataChannel } from "./data-channel.ts"
import { DESKTOP_START_TIMEOUT_MS, type DesktopMediaApi } from "./desktop-media.ts"

/** One logical stream per visible display on the existing machine Mux. */
export function desktopPreview(open: (id: string) => DataChannel): NonNullable<DesktopMediaApi["preview"]> {
  return (displayId, onFrame, onError) => {
    const channel = open(crypto.randomUUID())
    const timeout = setTimeout(() => fail(new Error("Desktop preview timed out")), DESKTOP_START_TIMEOUT_MS)
    let stopped = false

    function stop(): void {
      if (stopped) return
      stopped = true
      clearTimeout(timeout)
      channel.onopen = channel.onmessage = channel.onerror = channel.onclose = null
      channel.close()
    }
    function fail(error: unknown): void {
      if (stopped) return
      stop()
      onError(error instanceof Error ? error : new Error(String(error)))
    }
    channel.onerror = event => fail(event instanceof DataChannelErrorEvent ? event.error : new Error("Desktop preview failed"))
    channel.onclose = () => fail(new Error("Desktop preview closed"))
    channel.onopen = () => {
      try { channel.send(JSON.stringify({ displayId })) }
      catch (error) { fail(error) }
    }
    channel.onmessage = ({ data }) => {
      try {
        if (!(data instanceof ArrayBuffer) || !data.byteLength) throw new Error("Expected a JPEG preview")
        clearTimeout(timeout)
        onFrame(new Uint8Array(data))
        if (!stopped) channel.send("next")
      } catch (error) { fail(error) }
    }
    return stop
  }
}
