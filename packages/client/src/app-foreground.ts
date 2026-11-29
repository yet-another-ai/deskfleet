/** Native apps dispatch this when the process returns to the foreground. */
export const APP_FOREGROUND_EVENT = "deskfleet:foreground"
/** Native apps dispatch this when the process moves to the background. */
export const APP_BACKGROUND_EVENT = "deskfleet:background"

/** Wake signaling and peer recovery. A process switch may leave the page visible. */
export function dispatchAppForeground(): void {
  if (typeof window === "undefined") return
  window.dispatchEvent(new Event(APP_FOREGROUND_EVENT))
}

/** Mark a native WebView as backgrounded even when `document.visibilityState` stays visible. */
export function dispatchAppBackground(): void {
  if (typeof window === "undefined") return
  window.dispatchEvent(new Event(APP_BACKGROUND_EVENT))
}
