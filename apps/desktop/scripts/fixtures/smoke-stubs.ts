import { getMainIpc, handleApi } from "../../src/main/ipc.ts"
import { settingsEvents, terminalEvents } from "../../src/shared/ipc-events.ts"

/** Install offline settings and empty terminal stubs on main IPC for UI smoke fixtures without a daemon. */
export function installOfflineSmokeStubs(defaultRoot: string): void {
  handleApi(getMainIpc(), {
    listTerminals: terminalEvents.list, get: settingsEvents.get, getLaunchAtStartup: settingsEvents.getLaunchAtStartup,
    getKeepAwake: settingsEvents.getKeepAwake, getAutoDownloadUpdates: settingsEvents.getAutoDownloadUpdates,
    getWorktreeRoot: settingsEvents.getWorktreeRoot, getRemoteAgentSettings: settingsEvents.getRemoteAgentSettings,
    setRemoteAgentSettings: settingsEvents.setRemoteAgentSettings,
  }, {
    listTerminals: () => [], get: () => ({ enabled: false, status: "stopped" }),
    getLaunchAtStartup: () => ({ available: false, enabled: false }), getKeepAwake: () => ({ enabled: false }),
    getAutoDownloadUpdates: () => ({ enabled: true, pauseOnMetered: true, installSource: "desktop_installer" }),
    getWorktreeRoot: () => ({ root: null, defaultRoot }), getRemoteAgentSettings: () => ({ allowRead: false, allowOperate: false }),
    setRemoteAgentSettings: settings => settings,
  })
}
