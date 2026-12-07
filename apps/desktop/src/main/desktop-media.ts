import { desktopErrorReason } from "@deskfleet/protocol/control"
import {
  agentEvents, catalogChangedEvent, catalogEvents, desktopEvents, desktopMediaEvent,
  filesystemEvents, providersChangedEvent, providersEvents, systemEvents,
  terminalEvents, terminalSessionEvent,
} from "../shared/ipc-events.ts"
import { DesktopMediaController } from "./desktop-media-controller.ts"
import { disposeAll, DocumentScope, getMainIpc, handleApi, senderOf, targetWebContents, type MainIpcContext } from "./ipc.ts"

function withDesktopReason<T>(promise: Promise<T>): Promise<T> {
  return promise.catch(error => {
    const reason = desktopErrorReason(error)
    if (reason) throw Object.assign(error instanceof Error ? error : new Error(String(error)), { reason })
    throw error
  })
}

export function installDesktopMediaIpc(ctx: MainIpcContext = getMainIpc()): { close(): Promise<void> } {
  const scope = new DocumentScope<DesktopMediaController>({
    create: contents => new DesktopMediaController(
      event => { if (!contents.isDestroyed()) void ctx.emit(desktopMediaEvent, event, targetWebContents(contents)) },
      event => { if (!contents.isDestroyed()) void ctx.emit(terminalSessionEvent, event, targetWebContents(contents)) },
      () => { if (!contents.isDestroyed()) void ctx.emit(catalogChangedEvent, undefined, targetWebContents(contents)) },
      () => { if (!contents.isDestroyed()) void ctx.emit(providersChangedEvent, undefined, targetWebContents(contents)) },
    ),
    dispose: owner => { owner.dispose() },
    closedError: "Desktop window has closed",
  })
  const call = <T>(method: string, params?: unknown) =>
    withDesktopReason(scope.ensure(senderOf()).invoke(method, params) as Promise<T>)

  const dispose = disposeAll([
    handleApi(ctx, desktopEvents, {
      target: () => call("target"),
      capabilities: () => call("capabilities"),
      offer: req => call("offer", req),
      start: req => call("start", req),
      candidate: (sessionId, candidate) => call("candidate", { sessionId, candidate }),
      close: sessionId => call("close", { sessionId }),
    }),
    handleApi(ctx, agentEvents, { offer: req => call("agentOffer", req) }),
    handleApi(ctx, terminalEvents, {
      list: () => call("terminalList", {}),
      dial: req => call("terminalDial", req),
      hangup: terminalId => call("terminalHangup", { terminalId }),
      offer: req => call("terminalOffer", req),
    }),
    handleApi(ctx, catalogEvents, {
      list: () => call("catalogList", {}),
      createWorkspace: (name, directories) => call("workspaceCreate", { name, directories }),
      updateWorkspace: (workspaceId, name, directories) => call("workspaceUpdate", { workspaceId, name, directories }),
      deleteWorkspace: workspaceId => call("workspaceDelete", { workspaceId }),
    }),
    handleApi(ctx, filesystemEvents, {
      listDirectories: path => call("directoryList", path === undefined ? {} : { path }),
    }),
    handleApi(ctx, systemEvents, { status: () => call("systemStatus", {}) }),
    handleApi(ctx, providersEvents, {
      list: () => call("providerList", {}),
      create: provider => call("providerCreate", { provider }),
      update: (providerId, changes) => call("providerUpdate", { providerId, changes }),
      remove: providerId => call("providerRemove", { providerId }),
      test: provider => call("providerTest", { provider }),
      probe: provider => call("providerProbe", { provider }),
      discoverWorkspaces: providerId => call("providerDiscoverWorkspaces", { providerId }),
      discoverMcpServers: providerId => call("providerDiscoverMcpServers", { providerId }),
      install: provider => call("providerInstall", { provider }),
      login: provider => call("providerLogin", { provider }),
    }),
  ])
  return { async close() { dispose(); await scope.close() } }
}
