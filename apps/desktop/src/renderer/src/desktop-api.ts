import { defineInvoke, defineStreamInvoke, type EventContext, type InvokeEventa } from "@moeru/eventa"
import { createRendererIpc, invokeApi, onEvent } from "./ipc.ts"
import type { CentralApi, CentralEvent } from "@deskfleet/client/central"
import type { HostApi } from "@deskfleet/client/desktop-api"
import type { DesktopErrorReportingContext } from "@deskfleet/client/error-reporting-context"
import type { FileReadResourceProgress, FilesApi } from "@deskfleet/client/files"
import type { GoogleTagMessage } from "@deskfleet/client/google-tag"
import type { IncomingShareApi } from "@deskfleet/client/incoming-share"
import type { LocalChannelEvent, LocalChannelsApi } from "@deskfleet/client/local-channels"
import { RelayConnectionError, type RelayDeniedReason } from "@deskfleet/client/relay"
import { reportingCentral } from "@deskfleet/client/reporting-central"
import { deserializeCentralRequestError, type CentralRequestError, type SerializedCentralRequestError } from "@deskfleet/client/request-diagnostics"
import {
  appearanceChangedEvent, appearanceEvents, applicationDevtoolsChangedEvent, applicationEvents, applicationsEvents,
  centralContextEvent, centralEvent, centralEvents,
  filesChangedEvent, filesEvents, filesReadResourceEvent,
  filesUploadAttachmentEvent, googleTagEvents, incomingShareEvent, incomingShareEvents, localChannelEvents,
  MAIN_IPC_CHANNEL, MAIN_IPC_ERROR_CHANNEL, muxChannelEvents, nativeDesktopEvents,
  networkDiagnosticsEvents, onboardingEvents, openNotificationSessionEvent,
  settingsChangedEvent, settingsEvents, speechEvent,
  speechEvents, updatesChangedEvent,
  updatesEvents, windowsDesktopServiceChangedEvent,
  windowsDesktopServiceEvents,
  type DesktopIpcBridge, type FileStreamChunk, type LocalChannelDeliveryEvent, type MessageChannelEvents,
} from "../../shared/ipc-events.ts"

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
  api: HostApi
  incomingShare?: IncomingShareApi
  mainEventaContext: EventContext<any, any>
  sendGoogleTag(message: GoogleTagMessage): Promise<void>
  errorReportingContext(): Promise<DesktopErrorReportingContext | undefined>
  dispose(): void
}

export function createDesktopRendererClient(
  bridge: DesktopIpcBridge,
  reportCentralError: (error: CentralRequestError) => void,
  contexts?: { main?: EventContext<any, any> },
): DesktopRendererClient {
  const mainAdapter = contexts?.main ? undefined : createRendererIpc(bridge, MAIN_IPC_CHANNEL, MAIN_IPC_ERROR_CHANNEL)
  const mainCtx = contexts?.main ?? mainAdapter!.context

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

  const api: HostApi = {
    platform: bridge.platform,
    locale: bridge.locale,
    ...(central ? { central, onboarding: invokeApi(mainCtx, onboardingEvents) } : {}),
    onOpenNotificationSession: listener => onEvent(mainCtx, openNotificationSessionEvent, listener),
    application: {
      restart: appRaw.restart,
      edit: appRaw.edit,
      capturePage: rect => appRaw.capturePage(rect ? { x: rect.x, y: rect.y, width: rect.width, height: rect.height } : undefined),
      devtools: {
        isOpen: appRaw.devtoolsIsOpen,
        toggle: point => appRaw.devtoolsToggle(point ? { x: point.x, y: point.y } : undefined),
        inspect: point => appRaw.devtoolsInspect({ x: point.x, y: point.y }),
        onChanged: l => onEvent(mainCtx, applicationDevtoolsChangedEvent, l),
      },
    },
    appearance: { ...invokeApi(mainCtx, appearanceEvents), onChanged: l => onEvent(mainCtx, appearanceChangedEvent, l) },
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
  }
  const incomingShareBase = invokeApi(mainCtx, incomingShareEvents)
  const incomingShare: IncomingShareApi = {
    takePending: async () => (await incomingShareBase.takePending()) ?? undefined,
    discard: shareId => incomingShareBase.discard(shareId),
    onPending: listener => onEvent(mainCtx, incomingShareEvent, () => listener()),
  }
  const sendTag = defineInvoke(mainCtx, googleTagEvents.send)
  const getContext = defineInvoke(mainCtx, centralContextEvent)
  return {
    api,
    incomingShare,
    mainEventaContext: mainCtx,
    sendGoogleTag: message => sendTag([message]),
    errorReportingContext: () => bridge.includeCentral ? getContext([]).catch(() => undefined) : Promise.resolve(undefined),
    dispose() { mainAdapter?.dispose() },
  }
}
