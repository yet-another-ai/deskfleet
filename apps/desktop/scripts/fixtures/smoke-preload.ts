import { contextBridge, ipcRenderer, webUtils } from "electron"
import { DEFAULT_LOCALE, isAppLocale, LOCALE_ARGUMENT_PREFIX } from "@deskfleet/client/i18n"
import { providerActions } from "@deskfleet/client/providers"
import { isAgentManagementMethod } from "@deskfleet/protocol/management"
import type { DesktopMediaApi } from "@deskfleet/client/desktop-media"
import type { MachineFixtureEvent } from "../../../daemon/src/fixtures/machine-caller.ts"
import { isMainRendererUrl, MAIN_IPC_CHANNEL, MAIN_IPC_ERROR_CHANNEL, WINDOW_IPC_CHANNEL, WINDOW_IPC_ERROR_CHANNEL, type DesktopIpcBridge } from "../../src/shared/renderer-security.ts"

const ALLOWED = new Set([MAIN_IPC_CHANNEL, MAIN_IPC_ERROR_CHANNEL, WINDOW_IPC_CHANNEL, WINDOW_IPC_ERROR_CHANNEL])
const localeArg = process.argv.find(a => a.startsWith(LOCALE_ARGUMENT_PREFIX))?.slice(LOCALE_ARGUMENT_PREFIX.length)

/** The offline smoke shell supplies one explicit registration. Only its preload knows this IPC channel. */
function machineAdapter(): NonNullable<DesktopIpcBridge["localMachine"]> {
  const call = (method: string, params: unknown = {}) => ipcRenderer.invoke("smoke:machine", method, params)
  function subscribe(listener: (event: MachineFixtureEvent) => void) {
    const receive = (_: unknown, event: MachineFixtureEvent) => listener(event)
    ipcRenderer.on("smoke:machine", receive)
    return () => { ipcRenderer.off("smoke:machine", receive) }
  }
  const signaling: Pick<DesktopMediaApi, "candidate" | "close" | "onEvent"> = {
    candidate: (sessionId, candidate) => call("candidate", { sessionId, candidate }),
    close: sessionId => call("close", { sessionId }),
    onEvent: listener => subscribe(event => { if ("sessionId" in event) listener(event) }),
  }
  return {
    desktop: {
      ...signaling,
      target: () => call("target"), capabilities: () => call("capabilities"),
      daemonVersion: async () => "0.34.0",
      offer: request => call("offer", request), start: request => call("start", request),
    },
    agent: {
      ...signaling,
      offer: request => call("agentOffer", request),
      control: (method, params) => isAgentManagementMethod(method) ? call(method, params) : undefined,
    },
    terminal: {
      ...signaling,
      list: () => call("terminalList"), dial: request => call("terminalDial", request),
      hangup: terminalId => call("terminalHangup", { terminalId }), offer: request => call("terminalOffer", request),
      onSessionEvent: listener => subscribe(event => { if (event.kind === "terminalChanged" || event.kind === "terminalHungup") listener(event) }),
    },
    catalog: {
      list: () => call("catalogList"),
      createWorkspace: (name, directories, trusted) => call("workspaceCreate", { name, directories, ...(trusted === undefined ? {} : { trusted }) }),
      updateWorkspace: (workspaceId, name, directories, trusted) => call("workspaceUpdate", { workspaceId, name, directories, ...(trusted === undefined ? {} : { trusted }) }),
      deleteWorkspace: workspaceId => call("workspaceDelete", { workspaceId }),
      onChanged: listener => subscribe(event => { if (event.kind === "catalogChanged") listener() }),
    },
    filesystem: { listDirectories: path => call("directoryList", { path }) },
    system: { status: () => call("systemStatus") },
    providers: {
      list: () => call("providerList"), ...providerActions(call),
      onChanged: listener => subscribe(event => { if (event.kind === "providersChanged") listener() }),
    },
  }
}

/** Expose `__deskfleetIpc` without src/preload/index.ts's includeCentral=true side effect. */
export function exposeSmokePreload(includeCentral = false): void {
  if (!isMainRendererUrl(globalThis.location.href)) return
  const check = (c: string) => { if (!ALLOWED.has(c)) throw new Error(`Disallowed IPC channel: ${c}`) }
  const bridge: DesktopIpcBridge = {
    platform: process.platform as DesktopIpcBridge["platform"], locale: isAppLocale(localeArg) ? localeArg : DEFAULT_LOCALE, includeCentral,
    localMachine: includeCentral ? undefined : machineAdapter(),
    send: (c, p) => { check(c); ipcRenderer.send(c, p) },
    on: (c, l) => { check(c); const w = (_: unknown, p: unknown) => l({}, p); ipcRenderer.on(c, w); return () => { ipcRenderer.removeListener(c, w) } },
    pathForFile: file => webUtils.getPathForFile(file),
  }
  contextBridge.exposeInMainWorld("__deskfleetIpc", bridge)
}
