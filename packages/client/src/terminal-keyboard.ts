export type TerminalKeyboardInputEvent =
  | { kind: "text"; text: string }
  | { kind: "paste"; text: string }
  | { kind: "key"; key: string; ctrl?: boolean; alt?: boolean; shift?: boolean; meta?: boolean }
  | { kind: "blur" }

export interface TerminalKeyboardApi {
  /**
   * When true (iOS native `UITextView` bridge), the native responder owns keyboard focus
   * and emits committed text/keys directly instead of focusing `terminal.textarea`.
   * When false (Android `DeskFleetWebView`), `terminal.textarea` keeps focus while native
   * configures the WebView's `EditorInfo` for ASCII terminal input.
   */
  readonly ownsFocus: boolean
  setActive(active: boolean): Promise<void>
  onInput?(listener: (event: TerminalKeyboardInputEvent) => void): () => void
}
