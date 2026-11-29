import type { PluginListenerHandle } from "@capacitor/core"
import { dispatchAppBackground, dispatchAppForeground } from "@deskfleet/client/app-foreground"

/**
 * A switch back from another process suspends the WebView without
 * `visibilitychange` or `pageshow`. Peer and signaling recovery listen for
 * the foreground event instead.
 */
export function listenForNativeResume(
  addListener: (eventName: "resume", listenerFunc: () => void) => Promise<PluginListenerHandle>,
): Promise<PluginListenerHandle> {
  return addListener("resume", dispatchAppForeground)
}

/**
 * Native WebViews can keep `document.visibilityState === "visible"` after a
 * process switch. Propagate Capacitor's `pause` event so backgrounded sockets
 * do not renew login sessions.
 */
export function listenForNativeBackground(
  addListener: (eventName: "pause", listenerFunc: () => void) => Promise<PluginListenerHandle>,
): Promise<PluginListenerHandle> {
  return addListener("pause", dispatchAppBackground)
}
