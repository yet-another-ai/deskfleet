import { applyHostSettingsPatch, defaultHostSettings, type HostSettingsPatch } from "@deskfleet/protocol/host-settings"
import { getMainIpc, handleApi } from "../../src/main/ipc.ts"
import { settingsEvents, terminalEvents } from "../../src/shared/ipc-events.ts"

/** Install offline settings and empty terminal stubs on main IPC for UI smoke fixtures without a daemon. */
export function installOfflineSmokeStubs(defaultRoot: string): void {
  let values = defaultHostSettings()
  const snapshot = () => ({
    values: structuredClone(values),
    context: { defaultWorktreeRoot: defaultRoot, systemDefaultShell: "/bin/zsh", availableShells: [] },
  })
  handleApi(getMainIpc(), {
    listTerminals: terminalEvents.list, get: settingsEvents.get, getLaunchAtStartup: settingsEvents.getLaunchAtStartup,
    getKeepAwake: settingsEvents.getKeepAwake, getAutoDownloadUpdates: settingsEvents.getAutoDownloadUpdates,
    getHostSettings: settingsEvents.getHostSettings, patchHostSettings: settingsEvents.patchHostSettings,
    chooseHostSettingDirectory: settingsEvents.chooseHostSettingDirectory,
  }, {
    listTerminals: () => [], get: () => ({ enabled: false, status: "stopped" }),
    getLaunchAtStartup: () => ({ available: false, enabled: false }), getKeepAwake: () => ({ enabled: false }),
    getAutoDownloadUpdates: () => ({ enabled: true, pauseOnMetered: true, installSource: "desktop_installer" }),
    getHostSettings: () => snapshot(),
    patchHostSettings: (patch: HostSettingsPatch) => { values = applyHostSettingsPatch(values, patch); return snapshot() },
    chooseHostSettingDirectory: () => null,
  })
}
