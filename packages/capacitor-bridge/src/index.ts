import { registerPlugin, type PluginListenerHandle } from "@capacitor/core"
import type { ApplicationCaptureRect, ApplicationShareFileRequest } from "@deskfleet/client/application"
import type { CentralApi } from "@deskfleet/client/central"
import type { NativeTelemetrySink } from "@deskfleet/client/google-tag"
import type { HttpCentralClient } from "@deskfleet/client/http-central"
import type {
  ActiveNativeDesktop,
  NativeDesktopApi,
  NativeDesktopPresentation,
  NativeDesktopRequest,
} from "@deskfleet/client/native-desktop"
import {
  openNativeDesktopSession,
  type ViewerCommand,
  type ViewerEvent,
  type ViewerProcess,
} from "@deskfleet/client/native-desktop-session"
import {
  stunEndpoint,
  type NatTestResult,
  type NetworkDiagnosticsApi,
} from "@deskfleet/client/network-diagnostics"
import type { OutlineAudioApi, OutlineAudioStatus } from "@deskfleet/client/outline-audio"
import type { SessionWindowTarget } from "@deskfleet/client/session-window"
import { createBrowserFiles } from "@deskfleet/client/browser-files"
import { createCapacitorAppIconApi as appIconApi, type AppIconBridgePlugin } from "./app-icon.ts"
import { CapacitorFilesEndpoint, type FilesBridgePlugin } from "./files.ts"
import type { IncomingShareBridgePlugin, ShareTargetPlugin } from "./incoming-share.ts"
import { createCapacitorPortsApi as portsApi, type PortsBridgePlugin } from "./ports.ts"
import {
  createCapacitorSelectionMenuApi as selectionMenuApi,
  type SelectionMenuBridgePlugin,
} from "./selection-menu.ts"
import { createCapacitorSpeechApi as speechApi, type SpeechBridgePlugin } from "./speech.ts"
import {
  createCapacitorTerminalKeyboardApi as terminalKeyboardApi,
  type TerminalKeyboardBridgePlugin,
} from "./terminal-keyboard.ts"
export {
  createCapacitorIncomingShareApi,
  type CapacitorIncomingShare,
  type IncomingShareBridgePlugin,
  type ShareTargetPlugin,
} from "./incoming-share.ts"
export {
  ANDROID_TASK_NOTIFICATION_CHANNEL_ID,
  createCapacitorPushNotifications,
  mapCapacitorPushPermission,
  parseNotificationTarget,
  type CapacitorPushNotifications,
  type CapacitorPushNotificationsOptions,
  type PushNotificationTarget,
} from "./push-notifications.ts"

export interface TelemetryBridgePlugin {
  setTelemetryConsent(options: { enabled: boolean }): Promise<{ configured: boolean }>
  setTelemetryUserId(options: { userId: string | null }): Promise<{ configured: boolean }>
  logTelemetryEvent(options: {
    name: string
    params?: Record<string, string | number | boolean>
  }): Promise<{ configured: boolean }>
}

export interface WindowBootstrapResult {
  supportsMultipleWindows: boolean
  initialSession?: SessionWindowTarget
}

export interface DeskFleetBridgeCapacitorPlugin extends SpeechBridgePlugin, FilesBridgePlugin, IncomingShareBridgePlugin, PortsBridgePlugin, TelemetryBridgePlugin, SelectionMenuBridgePlugin, AppIconBridgePlugin, TerminalKeyboardBridgePlugin {
  authenticate(options: { url: string; callbackScheme: string }): Promise<{ url: string }>
  windowBootstrap(): Promise<WindowBootstrapResult>
  openSessionWindow(options: SessionWindowTarget): Promise<void>
  getInstallSource?(): Promise<{ installerPackageName: string | null }>
  /** Android's metered status for the active network. */
  getNetworkCost(): Promise<{ metered: boolean }>
  openExternal(options: { url: string }): Promise<void>
  open(options?: { sessionId?: string }): Promise<void>
  present?(options: { sessionId: string }): Promise<void>
  send(options: { sessionId?: string; command: string }): Promise<void>
  close(options?: { sessionId?: string }): Promise<void>
  testNat(options: { server: string }): Promise<NatTestResult>
  startOutlineAudio(): Promise<{ started: boolean }>
  stopOutlineAudio(): Promise<void>
  outlineAudioStatus(): Promise<OutlineAudioStatus>
  haptic(options: { kind: "activate" | "tick" }): Promise<void>
  capturePage(options?: ApplicationCaptureRect): Promise<{ pngBase64: string | null }>
  shareFile(options: { name: string; mimeType?: string; dataBase64: string }): Promise<void>
  addListener(
    eventName: "speechEvent",
    listenerFunc: Parameters<SpeechBridgePlugin["addListener"]>[1],
  ): Promise<PluginListenerHandle>
  addListener(
    eventName: "viewerEvent",
    listenerFunc: (data: { sessionId?: string; payload: string }) => void,
  ): Promise<PluginListenerHandle>
  addListener(
    eventName: "outlineAudioBands",
    listenerFunc: (data: { sampleRate: number; bins: string }) => void,
  ): Promise<PluginListenerHandle>
  addListener(
    eventName: "outlineAudioStopped",
    listenerFunc: () => void,
  ): Promise<PluginListenerHandle>
  addListener(
    eventName: "portsEvent",
    listenerFunc: Parameters<PortsBridgePlugin["addListener"]>[1],
  ): Promise<PluginListenerHandle>
  addListener(
    eventName: "selectionMenuAction",
    listenerFunc: Parameters<SelectionMenuBridgePlugin["addListener"]>[1],
  ): Promise<PluginListenerHandle>
  addListener(
    eventName: "terminalKeyboardEvent",
    listenerFunc: Parameters<TerminalKeyboardBridgePlugin["addListener"]>[1],
  ): Promise<PluginListenerHandle>
  addListener(
    eventName: "shareReceived",
    listenerFunc: Parameters<ShareTargetPlugin["addListener"]>[1],
  ): Promise<PluginListenerHandle>
}

export type ViewerBridgePlugin = Pick<
  DeskFleetBridgeCapacitorPlugin,
  "open" | "send" | "close" | "addListener"
> & {
  present?: DeskFleetBridgeCapacitorPlugin["present"]
}

export type OutlineAudioBridgePlugin = Pick<
  DeskFleetBridgeCapacitorPlugin,
  "startOutlineAudio" | "stopOutlineAudio" | "outlineAudioStatus" | "addListener"
>

export const DeskFleetBridge = registerPlugin<DeskFleetBridgeCapacitorPlugin>("DeskFleetBridge")

export type CapturePageBridgePlugin = Pick<DeskFleetBridgeCapacitorPlugin, "capturePage">
export type ShareFileBridgePlugin = Pick<DeskFleetBridgeCapacitorPlugin, "shareFile">

export function createCapacitorCapturePageApi(
  plugin: CapturePageBridgePlugin = DeskFleetBridge,
): (rect?: ApplicationCaptureRect) => Promise<Uint8Array | null> {
  return async rect => {
    const { pngBase64 } = await plugin.capturePage(rect)
    if (!pngBase64) return null
    return Uint8Array.from(atob(pngBase64), ch => ch.charCodeAt(0))
  }
}

function encodeBytesBase64(data: Uint8Array): string {
  // Avoid spreading large buffers past the JS engine's argument limit.
  const chunks: string[] = []
  for (let offset = 0; offset < data.length; offset += 8192) {
    chunks.push(String.fromCharCode(...data.subarray(offset, offset + 8192)))
  }
  return btoa(chunks.join(""))
}

export function createCapacitorShareFileApi(
  plugin: ShareFileBridgePlugin = DeskFleetBridge,
): (file: ApplicationShareFileRequest) => Promise<void> {
  return async file => {
    await plugin.shareFile({
      name: file.name,
      ...(file.mimeType ? { mimeType: file.mimeType } : {}),
      dataBase64: encodeBytesBase64(file.data),
    })
  }
}

export function createCapacitorAppIconApi(plugin: AppIconBridgePlugin = DeskFleetBridge) {
  return appIconApi(plugin)
}

export function createCapacitorFilesApi(central: CentralApi, plugin: FilesBridgePlugin = DeskFleetBridge) {
  return createBrowserFiles(central, () => new CapacitorFilesEndpoint(plugin))
}

export function createCapacitorPortsApi(central: CentralApi, plugin: PortsBridgePlugin = DeskFleetBridge) {
  return portsApi(central, plugin)
}

export function createCapacitorSpeechApi(plugin: SpeechBridgePlugin = DeskFleetBridge) {
  return speechApi(plugin)
}

export function createCapacitorSelectionMenuApi(plugin: SelectionMenuBridgePlugin = DeskFleetBridge) {
  return selectionMenuApi(plugin)
}

export function createCapacitorTerminalKeyboardApi(
  options: { ownsFocus: boolean },
  plugin: TerminalKeyboardBridgePlugin = DeskFleetBridge,
) {
  return terminalKeyboardApi(plugin, options)
}

export type { SelectionMenuBridgePayload, SelectionMenuBridgePlugin } from "./selection-menu.ts"
export type { TerminalKeyboardBridgePayload, TerminalKeyboardBridgePlugin } from "./terminal-keyboard.ts"

export function createCapacitorTelemetrySink(
  plugin: TelemetryBridgePlugin = DeskFleetBridge,
): NativeTelemetrySink {
  return {
    setConsent(enabled: boolean): void {
      void plugin.setTelemetryConsent({ enabled }).catch(() => {})
    },
    setUserId(userId: string | null): void {
      void plugin.setTelemetryUserId({ userId }).catch(() => {})
    },
    logEvent(name: string, params: Record<string, string | number | boolean>): void {
      void plugin.logTelemetryEvent({ name, params }).catch(() => {})
    },
  }
}

const toErrorEvent = (error: unknown): ViewerEvent => ({
  type: "error",
  error: error instanceof Error ? error.message : String(error),
})

export function spawnCapacitorDesktopViewer(
  onEvent: (event: ViewerEvent) => void,
  plugin: ViewerBridgePlugin = DeskFleetBridge,
  sessionId?: string,
): ViewerProcess {
  let closed = false
  let ready = false
  const pending: ViewerEvent[] = []
  const scope = sessionId !== undefined ? { sessionId } : undefined
  const emitError = (error: unknown) => {
    if (!closed) onEvent(toErrorEvent(error))
  }

  const listenerPromise = plugin.addListener("viewerEvent", ({ sessionId: eventSessionId, payload }) => {
    if (closed || (sessionId !== undefined && eventSessionId !== undefined && eventSessionId !== sessionId)) return
    try {
      const event = JSON.parse(payload) as ViewerEvent
      if (ready) onEvent(event)
      else pending.push(event)
    } catch (error) {
      emitError(error)
    }
  })

  const openPromise = listenerPromise.then(async () => {
    ready = true
    for (const queued of pending.splice(0)) {
      if (!closed) onEvent(queued)
    }
    if (!closed) await plugin.open(scope)
  })
  openPromise.catch(emitError)

  let sendChain = openPromise.catch(() => {})

  return {
    send(command: ViewerCommand): void {
      if (closed) return
      const payload = JSON.stringify(command)
      sendChain = sendChain
        .then(async () => {
          if (!closed) await plugin.send({ ...scope, command: payload })
        })
        .catch(emitError)
    },
    async close(): Promise<void> {
      if (closed) return
      closed = true
      await listenerPromise.then(h => h.remove()).catch(() => {})
      await plugin.close(scope).catch(() => {})
    },
  }
}

export interface CapacitorNativeDesktopOptions {
  multiSession?: boolean
}

interface ManagedDesktopSession extends ActiveNativeDesktop {
  handle: ReturnType<typeof openNativeDesktopSession>
}

export function createCapacitorNativeDesktopApi(
  central: CentralApi,
  plugin: ViewerBridgePlugin = DeskFleetBridge,
  options: CapacitorNativeDesktopOptions = {},
): NativeDesktopApi {
  if (!options.multiSession) {
    let active: ReturnType<typeof openNativeDesktopSession> | undefined
    return {
      async open(request: NativeDesktopRequest): Promise<void> {
        await active?.close()
        const session = openNativeDesktopSession(
          central,
          request,
          receive => spawnCapacitorDesktopViewer(receive, plugin),
          error => console.error("Capacitor native desktop session failed", error),
          () => { if (active === session) active = undefined },
        )
        active = session
        await session.ready
      },
    }
  }

  const sessions = new Map<string, ManagedDesktopSession>()
  const listeners = new Set<(active: ActiveNativeDesktop[]) => void>()
  let nextId = 0

  const snapshot = (): ActiveNativeDesktop[] =>
    Array.from(sessions.values(), ({ handle: _handle, target, ...item }) => ({ ...item, target: { ...target } }))

  const notify = (): void => {
    const current = snapshot()
    for (const listener of listeners) listener(current)
  }

  function setPresentation(sessionId: string, presentation: NativeDesktopPresentation): boolean {
    let changed = false
    for (const item of sessions.values()) {
      const next = item.sessionId === sessionId
        ? presentation
        : (presentation !== "hidden" && item.presentation !== "hidden" ? "hidden" : item.presentation)
      if (item.presentation !== next) {
        item.presentation = next
        changed = true
      }
    }
    return changed
  }

  async function present(sessionId: string): Promise<void> {
    const entry = sessions.get(sessionId)
    if (!entry) return
    await plugin.present?.({ sessionId })
    if (entry.status === "disconnected" || entry.status === "error") entry.handle.reconnect()
    if (setPresentation(sessionId, "fullscreen")) notify()
  }

  return {
    getActive: snapshot,
    onActiveChanged(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    present,
    async disconnect(sessionId: string): Promise<void> {
      await sessions.get(sessionId)?.handle.close()
    },
    async open(request: NativeDesktopRequest): Promise<void> {
      const existing = Array.from(sessions.values()).find(item =>
        item.target.teamId === request.target.teamId
        && item.target.machineId === request.target.machineId
        && item.displayId === request.displayId,
      )
      if (existing) {
        await present(existing.sessionId)
        return
      }

      const sessionId = `desktop-${++nextId}`
      setPresentation(sessionId, "fullscreen")
      const entry: ManagedDesktopSession = {
        sessionId,
        target: { ...request.target },
        displayId: request.displayId,
        title: "",
        status: "connecting",
        presentation: "fullscreen",
        handle: undefined!,
      }
      entry.handle = openNativeDesktopSession(
        central,
        request,
        receive => spawnCapacitorDesktopViewer(receive, plugin, sessionId),
        error => console.error("Capacitor native desktop session failed", error),
        () => {
          if (sessions.get(sessionId) === entry) {
            sessions.delete(sessionId)
            notify()
          }
        },
        {
          onState(state) {
            const idx = state.displays.length > 1 ? state.displays.findIndex(d => d.id === state.displayId) : -1
            entry.displayId = state.displayId
            entry.title = state.title
            entry.display = idx >= 0 ? (state.displays[idx]!.name || (state.displays[idx]!.displayNumber ?? idx + 1)) : undefined
            entry.status = state.status
            entry.error = state.error
            if (sessions.get(sessionId) === entry) notify()
          },
          onPresentation(presentation) {
            if (sessions.get(sessionId) === entry && setPresentation(sessionId, presentation)) notify()
          },
        },
      )
      sessions.set(sessionId, entry)
      notify()
      await entry.handle.ready
    },
  }
}

export function createCapacitorNetworkDiagnosticsApi(
  central: Pick<HttpCentralClient, "networkConfiguration">,
  plugin: Pick<DeskFleetBridgeCapacitorPlugin, "testNat"> = DeskFleetBridge,
  noStunServerMessage: string | (() => string | Promise<string>) = "This DeskFleet service has no IPv4 UDP STUN server configured. Contact the service administrator.",
): NetworkDiagnosticsApi {
  return {
    async testNat(): Promise<NatTestResult> {
      const configuration = await central.networkConfiguration()
      const server = stunEndpoint(configuration.stunUrls)
      if (!server) {
        const message = typeof noStunServerMessage === "function" ? await noStunServerMessage() : noStunServerMessage
        throw new Error(message)
      }
      return plugin.testNat({ server })
    },
  }
}

/** Drops events that arrive between unsubscribing and the asynchronous native listener removal. */
function nativeSubscription(add: (subscribed: () => boolean) => Promise<PluginListenerHandle>): () => void {
  let subscribed = true
  const handle = add(() => subscribed)
  return () => {
    subscribed = false
    void handle.then(item => item.remove())
  }
}

export function createCapacitorOutlineAudioApi(
  plugin: OutlineAudioBridgePlugin = DeskFleetBridge,
): OutlineAudioApi {
  return {
    status: () => plugin.outlineAudioStatus(),
    start: async () => (await plugin.startOutlineAudio()).started,
    stop: () => plugin.stopOutlineAudio(),
    onSpectrum: listener => nativeSubscription(subscribed => plugin.addListener("outlineAudioBands", ({ sampleRate, bins }) => {
      if (subscribed()) listener({ sampleRate, bins: Uint8Array.from(atob(bins), ch => ch.charCodeAt(0)) })
    })),
    onStopped: listener => nativeSubscription(subscribed => plugin.addListener("outlineAudioStopped", () => {
      if (subscribed()) listener()
    })),
  }
}
