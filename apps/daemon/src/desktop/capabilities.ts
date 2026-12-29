import { captureDisplays, desktopAudioSupported, desktopSupported, secureAttentionSupported, supportedVideoCodecs } from "@deskfleet/native"
import type { DesktopCapabilities, VideoCodec } from "@deskfleet/protocol/control"

/** Graphical capability discovery must not prevent headless machine access. */
export async function supportsDesktop(probe: () => Promise<boolean> = desktopSupported): Promise<boolean> {
  try { return await probe() }
  catch (error) { console.error("Desktop capability probe failed", error); return false }
}

export async function desktopCapabilities(
  native: {
    captureDisplays: typeof captureDisplays
    supportedVideoCodecs: typeof supportedVideoCodecs
    secureAttentionSupported: typeof secureAttentionSupported
    desktopAudioSupported?: typeof desktopAudioSupported
  } = { captureDisplays, supportedVideoCodecs, secureAttentionSupported, desktopAudioSupported },
  preview = false,
): Promise<DesktopCapabilities> {
  const displays = await native.captureDisplays()
  // JPEG previews never negotiate audio, control or a video encoder.
  if (preview) return { displays: displays.map(display => ({ ...display, codecs: [] })), audio: false }
  const secureAttention = native.secureAttentionSupported().catch(error => {
    console.error("Secure attention capability probe failed", error)
    return false
  })
  const audio = native.desktopAudioSupported
    ? native.desktopAudioSupported().catch(error => {
      console.error("Desktop audio capability probe failed", error)
      return false
    })
    : Promise.resolve(process.platform === "darwin")
  return {
    displays: await Promise.all(displays.map(async display => {
      let codecs: string[]
      try {
        codecs = await native.supportedVideoCodecs(display.id)
      } catch (error) {
        console.error(`Desktop codec probe failed for display ${display.id}`, error)
        codecs = []
      }
      return {
        ...display,
        codecs: codecs.filter((codec): codec is VideoCodec => codec === "h264" || codec === "h265" || codec === "av1" || codec === "pyrowave"),
      }
    })),
    audio: await audio,
    secureAttention: await secureAttention,
  }
}
