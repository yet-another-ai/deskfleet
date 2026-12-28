import { MAX_DESKTOP_CLIPBOARD_BYTES, splitDesktopTextChunks, type DesktopInputMessage } from "@deskfleet/client/desktop-input"

type Sender = (message: DesktopInputMessage) => boolean

/** One-shot modifiers never stay pressed while a mobile user chooses the next key. */
export function sendDesktopKey(send: Sender, code: string, modifiers: readonly string[] = []): void {
  const codes = [...modifiers, code]
  for (const entry of codes) {
    if (!send({ type: "key", code: entry, pressed: true, repeat: false })) {
      send({ type: "releaseAll" })
      return
    }
  }
  for (const entry of codes.reverse()) send({ type: "key", code: entry, pressed: false, repeat: false })
}

const SHIFTED_SYMBOLS: Record<string, string> = {
  "!": "Digit1", "@": "Digit2", "#": "Digit3", "$": "Digit4", "%": "Digit5",
  "^": "Digit6", "&": "Digit7", "*": "Digit8", "(": "Digit9", ")": "Digit0",
  "_": "Minus", "+": "Equal", "{": "BracketLeft", "}": "BracketRight", "|": "Backslash",
  ":": "Semicolon", "\"": "Quote", "~": "Backquote", "<": "Comma", ">": "Period", "?": "Slash",
}

function asciiPhysicalKey(ch: string): readonly [string, boolean] | undefined {
  if (/^[a-z]$/.test(ch)) return [`Key${ch.toUpperCase()}`, false]
  if (/^[A-Z]$/.test(ch)) return [`Key${ch}`, true]
  if (ch === "\t") return ["Tab", false]
  if (ch === "\n" || ch === "\r") return ["Enter", false]
  const unshifted = textKey(ch)
  if (unshifted) return [unshifted, false]
  const shifted = SHIFTED_SYMBOLS[ch]
  return shifted ? [shifted, true] : undefined
}

function sendSecureText(send: Sender, text: string): void {
  if (!send({ type: "releaseAll" })) return
  const chunks = splitDesktopTextChunks(text)
  let sentDirectly = true
  for (const chunk of chunks) {
    if (!send({ type: "text", text: chunk })) {
      sentDirectly = false
      break
    }
  }
  if (sentDirectly) return
  // Fall back to physical ASCII keystrokes only for legacy 0.33/0.34 JSON hosts.
  const strokes: (readonly [string, boolean])[] = []
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!
    if (ch === "\r" && text[i + 1] === "\n") continue
    const mapped = asciiPhysicalKey(ch)
    if (mapped) strokes.push(mapped)
  }
  if (!strokes.length) return
  let shiftDown = false
  for (const [code, shifted] of strokes) {
    if (shifted !== shiftDown) {
      if (!send({ type: "key", code: "ShiftLeft", pressed: shifted, repeat: false })) {
        send({ type: "releaseAll" })
        return
      }
      shiftDown = shifted
    }
    if (
      !send({ type: "key", code, pressed: true, repeat: false })
      || !send({ type: "key", code, pressed: false, repeat: false })
    ) {
      send({ type: "releaseAll" })
      return
    }
  }
  if (shiftDown && !send({ type: "key", code: "ShiftLeft", pressed: false, repeat: false })) {
    send({ type: "releaseAll" })
  }
}

/** Explicit IME commits use the ordered clipboard + paste path, except secure password inputs which type physical keys directly. */
export function sendDesktopText(send: Sender, raw: string, platform: string, pasteShift = false, secure = false): void {
  const text = raw.replaceAll("\0", "")
  if (!text || new TextEncoder().encode(text).byteLength > MAX_DESKTOP_CLIPBOARD_BYTES) return
  if (secure) {
    sendSecureText(send, text)
    return
  }
  if (!send({ type: "releaseAll" }) || !send({ type: "clipboard", text })) return
  sendDesktopKey(send, "KeyV", [platform === "darwin" ? "MetaLeft" : "ControlLeft", ...(pasteShift ? ["ShiftLeft"] : [])])
}

export function textKey(text: string): string | undefined {
  if (/^[a-z]$/i.test(text)) return `Key${text.toUpperCase()}`
  if (/^[0-9]$/.test(text)) return `Digit${text}`
  return ({ " ": "Space", "[": "BracketLeft", "]": "BracketRight", "\\": "Backslash", "/": "Slash", ".": "Period", ",": "Comma", "-": "Minus", "=": "Equal", "`": "Backquote", ";": "Semicolon", "'": "Quote" } as Record<string, string>)[text]
}
