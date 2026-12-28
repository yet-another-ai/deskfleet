import { applyHostSettingsPatch, defaultHostSettings, type HostSettingsPatch } from "@deskfleet/protocol/host-settings"
import { ipcMain } from "electron"
import type { CatalogSnapshot } from "@deskfleet/client/catalog"
import { getMainIpc, handleApi, isMainRendererSender } from "../../src/main/core/ipc.ts"
import { settingsEvents } from "../../src/shared/ipc-events.ts"

/** Install offline settings and empty terminal stubs on main IPC for UI smoke fixtures without a daemon. */
export function installOfflineSmokeStubs(defaultRoot: string, catalog?: CatalogSnapshot): void {
  ipcMain.handle("smoke:machine", (event, method: string) => {
    if (!isMainRendererSender(event)) throw new Error("Unexpected smoke caller")
    if (method === "target") return { id: "local-daemon", name: catalog?.machineName ?? "Appearance smoke", online: !!catalog, desktop: false }
    if (method === "catalogList" && catalog) return catalog
    if (method === "providerList") return { revision: "updates-smoke", shellEnvironmentDefault: true, templates: [], providers: [] }
    if (method === "terminalList" || method === "_deskfleet/session/list") return []
    throw new Error(`Offline smoke machine: ${method}`)
  })
  let values = defaultHostSettings()
  const snapshot = () => ({
    values: structuredClone(values),
    context: { defaultWorktreeRoot: defaultRoot, systemDefaultShell: "/bin/zsh", availableShells: [] },
  })
  handleApi(getMainIpc(), {
    get: settingsEvents.get, getLaunchAtStartup: settingsEvents.getLaunchAtStartup,
    getKeepAwake: settingsEvents.getKeepAwake, getPrivacyScreen: settingsEvents.getPrivacyScreen, getAutoDownloadUpdates: settingsEvents.getAutoDownloadUpdates,
    getHostSettings: settingsEvents.getHostSettings, patchHostSettings: settingsEvents.patchHostSettings,
    chooseHostSettingDirectory: settingsEvents.chooseHostSettingDirectory,
  }, {
    get: () => ({ enabled: false, status: "stopped" }),
    getLaunchAtStartup: () => ({ available: false, enabled: false }), getKeepAwake: () => ({ agent: false, remoteControl: false }), getPrivacyScreen: () => ({ enabled: false }),
    getAutoDownloadUpdates: () => ({ enabled: true, pauseOnMetered: true, installSource: "desktop_installer" }),
    getHostSettings: () => snapshot(),
    patchHostSettings: (patch: HostSettingsPatch) => { values = applyHostSettingsPatch(values, patch); return snapshot() },
    chooseHostSettingDirectory: () => null,
  })
}
