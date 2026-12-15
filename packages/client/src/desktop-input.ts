import type { DesktopErrorReason } from "./desktop-media.ts"

/** Keys/buttons/settings use ordered delivery; movement and clipboard have separate lanes. */
export const DESKTOP_INPUT_CHANNEL = "deskfleet-input"
export const DESKTOP_POINTER_CHANNEL = "deskfleet-pointer"
export const DESKTOP_CLIPBOARD_CHANNEL = "deskfleet-clipboard"

/** Maximum UTF-8 byte length for synchronized plain-text clipboard payloads. */
export const MAX_DESKTOP_CLIPBOARD_BYTES = 32 * 1024

/** Browser button numbering: primary, auxiliary, secondary, back, forward. */
export type DesktopPointerButton = 0 | 1 | 2 | 3 | 4

/** Coordinates are relative to the captured display, normalized to [0, 1]. */
export type DesktopInputMessage =
  | { type: "pointerMove"; x: number; y: number }
  | { type: "pointerButton"; button: DesktopPointerButton; pressed: boolean; x: number; y: number }
  /** Scroll deltas use CSS pixels; positive values scroll right/down. */
  | { type: "wheel"; deltaX: number; deltaY: number }
  /** Physical KeyboardEvent.code, interpreted using the target machine's layout. */
  | { type: "key"; code: string; pressed: boolean; repeat: boolean }
  /** Windows secure attention sequence, handled by the authorized desktop service. */
  | { type: "secureAttention" }
  /** Bidirectional plain-text clipboard synchronization while control is enabled. */
  | { type: "clipboard"; text: string }
  | { type: "releaseAll" }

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
