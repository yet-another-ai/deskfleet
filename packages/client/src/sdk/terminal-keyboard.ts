import { defineKey } from "injeca"
import type { TerminalKeyboardApi } from "../terminal-keyboard.ts"

/**
 * Exclusive client SDK capability for mobile native terminal keyboard integration
 * (Android WebView ASCII `EditorInfo` hints and iOS native ASCII-capable `UITextView` bridge).
 */
export const terminalKeyboardApiKey = defineKey<TerminalKeyboardApi>("deskfleet:sdk:terminal-keyboard", {
  exclusive: true,
})
