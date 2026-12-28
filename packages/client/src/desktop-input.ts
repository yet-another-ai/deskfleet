import type { DesktopErrorReason } from "./desktop-media.ts"

/** Keys/buttons/settings use ordered delivery; movement and clipboard have separate lanes. */
export const DESKTOP_INPUT_CHANNEL = "deskfleet-input"
export const DESKTOP_POINTER_CHANNEL = "deskfleet-pointer"
export const DESKTOP_CLIPBOARD_CHANNEL = "deskfleet-clipboard"

/** Maximum UTF-8 byte length for synchronized plain-text clipboard payloads. */
export const MAX_DESKTOP_CLIPBOARD_BYTES = 32 * 1024

/** Maximum UTF-8 byte length for a single direct text injection event. */
export const MAX_DESKTOP_TEXT_BYTES = 1024

const utf8Encoder = new TextEncoder()

/** Split UTF-8 text on code-point boundaries so each chunk fits within MAX_DESKTOP_TEXT_BYTES. */
export function splitDesktopTextChunks(text: string, maxBytes = MAX_DESKTOP_TEXT_BYTES): string[] {
  const chunks: string[] = []
  let current = ""
  let currentBytes = 0
  for (const ch of text) {
    const chBytes = utf8Encoder.encode(ch).byteLength
    if (current && currentBytes + chBytes > maxBytes) {
      chunks.push(current)
      current = ch
      currentBytes = chBytes
    } else {
      current += ch
      currentBytes += chBytes
    }
  }
  if (current) chunks.push(current)
  return chunks
}

export type { DesktopInputMessage, DesktopPointerButton } from "@deskfleet/protocol/desktop-input"

/** Live settings share the ordered channel so disabling control follows held-key releases. */
export interface DesktopSettingsMessage {
  type: "configure"
  requestId: number
  audio: boolean
  control: boolean
}

export type DesktopInputReply =
  | { type: "ready" }
  | { type: "resetInput" }
  | { type: "error"; error: string; reason?: DesktopErrorReason }
  /** One input was rejected; media and subsequent input remain available. */
  | { type: "inputError"; error: string }
  | { type: "configured"; requestId: number; control: boolean; audio: boolean }
  | { type: "configurationError"; requestId: number; control: boolean; audio: boolean; error: string; reason?: DesktopErrorReason }
  | { type: "clipboard"; text: string }
  | { type: "textInputFocus"; focused: boolean; secure?: boolean; activated?: boolean }
