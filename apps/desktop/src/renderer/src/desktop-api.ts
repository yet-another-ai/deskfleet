import { defineInvoke, defineInvokes, defineStreamInvoke, type Eventa, type EventContext, type InvokeEventa } from "@moeru/eventa"
import { createContext, type ElectronIpcRendererLike } from "@moeru/eventa/adapters/electron/renderer"
import type { CentralApi, CentralEvent } from "@deskfleet/client/central"
import type { DeskfleetDesktopApi } from "@deskfleet/client/desktop-api"
import { isDesktopErrorReason } from "@deskfleet/client/desktop-media"
import type { DesktopErrorReportingContext } from "@deskfleet/client/error-reporting-context"
import type { FileReadResourceProgress, FilesApi } from "@deskfleet/client/files"
import type { GoogleTagMessage } from "@deskfleet/client/google-tag"
import type { LocalChannelEvent, LocalChannelsApi } from "@deskfleet/client/local-channels"
import { RelayConnectionError, type RelayDeniedReason } from "@deskfleet/client/relay"
import { reportingCentral } from "@deskfleet/client/reporting-central"
import { deserializeCentralRequestError, type CentralRequestError, type SerializedCentralRequestError } from "@deskfleet/client/request-diagnostics"
import {
  agentEvents, appearanceChangedEvent, appearanceEvents, applicationDevtoolsChangedEvent, applicationEvents, applicationExitPromptChangedEvent, applicationsEvents,
  catalogChangedEvent, catalogEvents, centralContextEvent, centralEvent, centralEvents,
  desktopEvents, desktopMediaEvent, filesChangedEvent, filesEvents, filesReadResourceEvent,
  filesUploadAttachmentEvent, filesystemEvents, googleTagEvents, localChannelEvents,
  MAIN_IPC_CHANNEL, MAIN_IPC_ERROR_CHANNEL, muxChannelEvents, nativeDesktopEvents,
  networkDiagnosticsEvents, onboardingEvents, openNotificationSessionEvent,
  providersChangedEvent, providersEvents, settingsChangedEvent, settingsEvents, speechEvent,
  speechEvents, systemEvents, terminalEvents, terminalSessionEvent, updatesChangedEvent,
  updatesEvents, WINDOW_IPC_CHANNEL, WINDOW_IPC_ERROR_CHANNEL, windowsDesktopServiceChangedEvent,
  windowsDesktopServiceEvents,
  type DesktopIpcBridge, type FileStreamChunk, type LocalChannelDeliveryEvent, type MessageChannelEvents,
} from "../../shared/ipc-events.ts"

function ipcRendererFromBridge(bridge: DesktopIpcBridge): ElectronIpcRendererLike {
  const disposers = new Map<unknown, () => void>()
  return {
    on(channel, listener) { const off = bridge.on(channel, (e, p) => listener(e as never, p)); disposers.set(listener, off); return off },
    removeListener(_channel, listener) { disposers.get(listener)?.(); disposers.delete(listener) },
    send(channel, ...args) { bridge.send(channel, args[0]) },
  }
}

function onEvent<T>(ctx: EventContext<any, any>, event: Eventa<T>, listener: (payload: T) => void): () => void {
  const handler = (ev: Eventa<T>) => { listener(ev.body as T) }
  ctx.on(event, handler)
  return () => { ctx.off(event, handler) }
}

function invokeApi<T extends Record<string, InvokeEventa<any, any>>>(
  ctx: EventContext<any, any>,
  events: T,
  mapError?: (error: unknown) => never,
): { [K in keyof T]: T[K] extends InvokeEventa<infer R, infer A> ? A extends unknown[] ? (...args: A) => Promise<R> : never : never } {
  const invokes = defineInvokes(ctx, events)
  return Object.fromEntries(Object.keys(events).map(k => [k, async (...args: unknown[]) => {
    try { return await (invokes[k] as any)(args) }
    catch (error) { if (mapError) mapError(error); throw error }
  }])) as any
}

function rethrowDesktopError(raw: unknown): never {
  if (raw && typeof raw === "object" && "reason" in raw && isDesktopErrorReason((raw as { reason: unknown }).reason)) {
    throw Object.assign(raw instanceof Error ? raw : new Error(String(raw)), { reason: (raw as { reason: unknown }).reason })
  }
  throw raw
}

function rethrowCentralError(raw: unknown): never {
  const req = raw && typeof raw === "object" && "centralRequestError" in raw
    ? (raw as { centralRequestError?: SerializedCentralRequestError }).centralRequestError : undefined
  if (!req) throw raw
  const error = deserializeCentralRequestError(req)
  if (raw instanceof Error && raw.message) error.message = raw.message
  throw error
}

function rethrowRelayError(raw: unknown): never {
  const reason = raw && typeof raw === "object" && "relayDeniedReason" in raw
    ? (raw as { relayDeniedReason?: RelayDeniedReason }).relayDeniedReason : undefined
  if (reason) throw new RelayConnectionError(reason)
  throw raw
}

async function consumeStream<Res, Req>(
  ctx: EventContext<any, any>,
  event: InvokeEventa<FileStreamChunk<Res>, Req>,
  payload: Req,
  options?: { onProgress?: (progress: FileReadResourceProgress) => void; signal?: AbortSignal },
): Promise<Res> {
  options?.signal?.throwIfAborted()
  const stream = defineStreamInvoke(ctx, event)(payload, options?.signal ? { signal: options.signal } : undefined)
  const reader = stream.getReader()
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) throw new Error("File operation stream ended without a result")
      if (value.kind === "progress") options?.onProgress?.(value.progress)
      else return value.value
    }
  } finally { reader.releaseLock() }
}

function messageChannelsClient(ctx: EventContext<any, any>, events: MessageChannelEvents): LocalChannelsApi {
  const api = invokeApi(ctx, events.invokes, rethrowRelayError)
  const listeners = new Set<(event: LocalChannelEvent) => void>()
  let unsubscribe: (() => void) | undefined
  const onDelivery = (value: LocalChannelDeliveryEvent) => {
    try {
      const event: LocalChannelEvent = value.kind === "message"
        ? { connectionId: value.connectionId, kind: "message", data: value.data }
        : value
      for (const listener of listeners) listener(event)
    } finally {
      if (value.kind === "message" && value.sequence !== undefined) void api.ack(value.connectionId, value.sequence).catch(() => {})
    }
  }
  return {
    open: api.open,
    send: api.send,
    close: api.close,
    onEvent(listener) {
      if (!listeners.size) unsubscribe = onEvent(ctx, events.delivery, onDelivery)
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
        if (!listeners.size) { unsubscribe?.(); unsubscribe = undefined }
      }
    },
  }
}

export interface DesktopRendererClient {
  api: DeskfleetDesktopApi
  mainEventaContext: EventContext<any, any>
  windowEventaContext: EventContext<any, any>
  sendGoogleTag(message: GoogleTagMessage): Promise<void>
  errorReportingContext(): Promise<DesktopErrorReportingContext | undefined>
  dispose(): void
}

export function createDesktopRendererClient(
  bridge: DesktopIpcBridge,
  reportCentralError: (error: CentralRequestError) => void,
  contexts?: { main?: EventContext<any, any>; window?: EventContext<any, any> },
): DesktopRendererClient {
  const ipc = contexts?.main && contexts?.window ? undefined : ipcRendererFromBridge(bridge)
  const mainAdapter = contexts?.main ? undefined : createContext(ipc!, { messageEventName: MAIN_IPC_CHANNEL, errorEventName: MAIN_IPC_ERROR_CHANNEL })
  const windowAdapter = contexts?.window ? undefined : createContext(ipc!, { messageEventName: WINDOW_IPC_CHANNEL, errorEventName: WINDOW_IPC_ERROR_CHANNEL })
  const mainCtx = contexts?.main ?? mainAdapter!.context
  const windowCtx = contexts?.window ?? windowAdapter!.context

  const desktop = { ...invokeApi(mainCtx, desktopEvents, rethrowDesktopError), onEvent: (l: Parameters<DeskfleetDesktopApi["desktop"]["onEvent"]>[0]) => onEvent(mainCtx, desktopMediaEvent, l) }
  const peerSignaling = { candidate: desktop.candidate, close: desktop.close, onEvent: desktop.onEvent }
  const filesBase = invokeApi(mainCtx, filesEvents)
  const files: FilesApi = {
    ...filesBase,
    ...(bridge.pathForFile ? {
      async enqueueDropped(dataTransfer, destination) {
        const paths = Array.from(dataTransfer.files, file => bridge.pathForFile!(file as File)).filter(Boolean)
        const ids: string[] = []
        for (const path of paths) ids.push(await filesBase.enqueue({ source: { target: { kind: "local" }, path }, destination }))
        return ids
      },
    } : {}),
    readResource: (request, options) => consumeStream(mainCtx, filesReadResourceEvent, request, options),
    uploadAttachment: (request, options) => consumeStream(mainCtx, filesUploadAttachmentEvent, request, options),
    onChanged: listener => onEvent(mainCtx, filesChangedEvent, listener),
  }
  const appRaw = invokeApi(mainCtx, applicationEvents)
  const { getLinuxKeyring, setLinuxKeyring, ...settingsBase } = invokeApi(mainCtx, settingsEvents)
  const settingsRaw = bridge.platform === "linux" ? { ...settingsBase, getLinuxKeyring, setLinuxKeyring } : settingsBase

  const central = bridge.includeCentral
    ? reportingCentral({
      ...invokeApi(mainCtx, centralEvents, rethrowCentralError),
      onEvent: (listener: (event: CentralEvent) => void) => onEvent(mainCtx, centralEvent, listener),
    } as unknown as CentralApi, reportCentralError)
    : undefined

  const api: DeskfleetDesktopApi = {
    platform: bridge.platform,
    locale: bridge.locale,
    ...(central ? { central, onboarding: invokeApi(mainCtx, onboardingEvents) } : {}),
    onOpenNotificationSession: listener => onEvent(mainCtx, openNotificationSessionEvent, listener),
    application: {
      restart: appRaw.restart,
      edit: appRaw.edit,
      devtools: {
        isOpen: appRaw.devtoolsIsOpen,
        toggle: point => appRaw.devtoolsToggle(point ? { x: point.x, y: point.y } : undefined),
        inspect: point => appRaw.devtoolsInspect({ x: point.x, y: point.y }),
        onChanged: l => onEvent(mainCtx, applicationDevtoolsChangedEvent, l),
      },
      exit: {
        getPrompt: appRaw.exitGetPrompt,
        respond: appRaw.exitRespond,
        onPromptChanged: l => onEvent(mainCtx, applicationExitPromptChangedEvent, l),
      },
    },

    appearance: { ...invokeApi(windowCtx, appearanceEvents), onChanged: l => onEvent(windowCtx, appearanceChangedEvent, l) },
    applications: invokeApi(mainCtx, applicationsEvents),
    networkDiagnostics: invokeApi(mainCtx, networkDiagnosticsEvents),
    ...(bridge.platform === "darwin" || bridge.platform === "win32"
      ? { speech: { ...invokeApi(mainCtx, speechEvents), onEvent: l => onEvent(mainCtx, speechEvent, l) } } : {}),
    updates: { ...invokeApi(mainCtx, updatesEvents), onChanged: l => onEvent(mainCtx, updatesChangedEvent, l) },
    ...(bridge.platform === "win32" ? {
      windowsDesktopService: {
        ...invokeApi(mainCtx, windowsDesktopServiceEvents),
        onChanged: l => onEvent(mainCtx, windowsDesktopServiceChangedEvent, l),
      },
    } : {}),
    nativeDesktop: invokeApi(mainCtx, nativeDesktopEvents),
    files,
    localChannels: messageChannelsClient(mainCtx, localChannelEvents),
    muxChannels: messageChannelsClient(mainCtx, muxChannelEvents),
    settings: { ...settingsRaw, onChanged: l => onEvent(mainCtx, settingsChangedEvent, l) },
    catalog: { ...invokeApi(mainCtx, catalogEvents, rethrowDesktopError), onChanged: l => onEvent(mainCtx, catalogChangedEvent, () => l()) },
    filesystem: invokeApi(mainCtx, filesystemEvents, rethrowDesktopError),
    system: invokeApi(mainCtx, systemEvents, rethrowDesktopError),
    providers: { ...invokeApi(mainCtx, providersEvents, rethrowDesktopError), onChanged: l => onEvent(mainCtx, providersChangedEvent, () => l()) },
    agent: { ...invokeApi(mainCtx, agentEvents, rethrowDesktopError), ...peerSignaling },
    terminal: { ...invokeApi(mainCtx, terminalEvents, rethrowDesktopError), onSessionEvent: l => onEvent(mainCtx, terminalSessionEvent, l), ...peerSignaling },
    desktop,
  }
  const sendTag = defineInvoke(mainCtx, googleTagEvents.send)
  const getContext = defineInvoke(mainCtx, centralContextEvent)
  return {
    api,
    mainEventaContext: mainCtx,
    windowEventaContext: windowCtx,
    sendGoogleTag: message => sendTag([message]),
    errorReportingContext: () => bridge.includeCentral ? getContext([]).catch(() => undefined) : Promise.resolve(undefined),
    dispose() { mainAdapter?.dispose(); windowAdapter?.dispose() },
  }
}
