/** True for in-progress IME composition or WebKit's post-compositionend keyCode 229. */
export function isImeKeyEvent(event: KeyboardEvent): boolean {
  return event.isComposing || event.keyCode === 229
}
