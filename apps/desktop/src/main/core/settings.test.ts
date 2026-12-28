import { EventEmitter } from "node:events"
import type { BrowserWindow } from "electron"
import { afterEach, beforeEach, expect, test, vi } from "vitest"
import type { HostSettingsController } from "./host-settings-controller.ts"
import { applyHostSettingsPatch, defaultHostSettings, type HostSettingsPatch, type HostSettingsSnapshot } from "@deskfleet/protocol/host-settings"
import { BUNDLED_RENDERER_URL } from "../../shared/renderer-security.ts"
import type { DesktopIpcBridge } from "../../shared/ipc-events.ts"
import { createDesktopRendererClient } from "../../renderer/src/desktop-api.ts"

const { ipcMain, showOpenDialog, fromWebContents, isSupported, checkNotificationAccess, requestNotificationAccess } = await vi.hoisted(async () => ({
  ipcMain: new (await import("node:events")).EventEmitter(),
  showOpenDialog: vi.fn(),
  fromWebContents: vi.fn(),
  isSupported: vi.fn(() => true),
  checkNotificationAccess: vi.fn<() => Promise<"default" | "granted" | "denied" | "unsupported" | null>>(async () => null),
  requestNotificationAccess: vi.fn<() => Promise<"default" | "granted" | "denied" | "unsupported" | null>>(async () => null),
}))
vi.mock("electron", () => ({ ipcMain, dialog: { showOpenDialog }, BrowserWindow: { fromWebContents }, Notification: { isSupported } }))
vi.mock("@deskfleet/native", () => ({ checkNotificationAccess, requestNotificationAccess }))
vi.mock("./launch-at-startup.ts", () => ({ getLaunchAtStartup: vi.fn(), setLaunchAtStartup: vi.fn() }))
import { createTestMainContainer } from "../test/container.ts"
import { getLaunchAtStartup, setLaunchAtStartup } from "./launch-at-startup.ts"
import { attachMainRenderer, getMainIpc, resetDesktopIpc } from "./ipc.ts"
import { desktopPreferencesCoreKey, keepAwakeCoreKey, localAgentCoreKey, privacyScreenCoreKey, updatesCoreKey } from "./keys.ts"
import { provideSettings, publishLocalAgentState } from "./settings.ts"

const closers: Array<() => Promise<void> | void> = []
const empty = {} as never
beforeEach(() => {
  vi.clearAllMocks()
  isSupported.mockReturnValue(true)
  checkNotificationAccess.mockResolvedValue(null)
  requestNotificationAccess.mockResolvedValue(null)
})
afterEach(async () => {
  await Promise.all(closers.splice(0).map(fn => fn()))
  resetDesktopIpc()
  ipcMain.removeAllListeners()
})

async function setup(mocks: {
  controller?: unknown; keepAwake?: unknown; privacyScreen?: unknown; notifications?: unknown
  hostSettings?: unknown; updates?: unknown; linuxKeyring?: unknown
} = {}) {
  const preferences = mocks.notifications
    ? {
        get: vi.fn(() => (mocks.notifications as { get: () => unknown }).get()),
        set: vi.fn((_key: string, value: unknown) => (mocks.notifications as { set: (v: unknown) => unknown }).set(value)),
      }
    : empty
  const { container, stop, resolve } = createTestMainContainer({
    ctx: getMainIpc(),
    provide: [
      [localAgentCoreKey, mocks.controller ?? empty],
      [keepAwakeCoreKey, mocks.keepAwake ?? empty],
      [privacyScreenCoreKey, mocks.privacyScreen ?? empty],
      [desktopPreferencesCoreKey, preferences],
      ...(mocks.updates ? [[updatesCoreKey, { controller: empty, settings: mocks.updates }] as const] : []),
    ],
  })
  const settings = provideSettings(container)
  await settings.hostSettings.replace(() => (mocks.hostSettings ?? empty) as HostSettingsController)
  if (mocks.linuxKeyring) await settings.linuxKeyring.replace(() => mocks.linuxKeyring as never)
  await resolve({ ipc: settings.ipc })
  closers.push(stop)
  const mainFrame = { url: BUNDLED_RENDERER_URL }
  const ee = new EventEmitter()
  const sender = Object.assign(ee, {
    mainFrame, destroyed: false, isDestroyed() { return this.destroyed },
    send(ch: string, payload: unknown) { ee.emit("ipc-send", ch, payload) },
  })
  const window = { webContents: sender } as unknown as BrowserWindow
  attachMainRenderer(window)
  const bridge: DesktopIpcBridge = {
    platform: "linux", locale: "en-US", includeCentral: false,
    send: (ch, payload) => { ipcMain.emit(ch, { sender, senderFrame: mainFrame }, payload) },
    on: (ch, fn) => { const h = (c: string, p: unknown) => { if (c === ch) fn({}, p) }; sender.on("ipc-send", h); return () => sender.off("ipc-send", h) },
  }
  const client = createDesktopRendererClient(bridge, () => {})
  closers.push(() => client.dispose())
  return { api: client.api.settings, window }
}

test("host settings validate patches before persistence and support directory chooser", async () => {
  const snapshot: HostSettingsSnapshot = {
    values: defaultHostSettings(),
    context: {
      defaultWorktreeRoot: "/home/user/.deskfleet/machine/session-worktrees",
      systemDefaultShell: "/bin/zsh",
      availableShells: [{ path: "/bin/zsh", label: "zsh (/bin/zsh)" }],
    },
  }
  const hostSettings = {
    get: vi.fn(async () => structuredClone(snapshot)),
    patch: vi.fn(async (patch: HostSettingsPatch) => ({
      ...snapshot,
      values: applyHostSettingsPatch(snapshot.values, patch),
    })),
  }
  const { api, window } = await setup({ hostSettings })

  for (const invalid of [
    null,
    true,
    [],
    { "unknown.key": true },
    { "remoteAgents.allowRead": "true" },
    { "worktrees.cleanup.inactiveDays": 0 },
    { "worktrees.branchNaming": "custom" },
    { "worktrees.root": "relative/path" },
    { "terminal.defaultShell": "zsh" },
  ]) {
    await expect(api.patchHostSettings(invalid as never)).rejects.toThrow()
  }
  expect(hostSettings.patch).not.toHaveBeenCalled()

  await expect(api.getHostSettings()).resolves.toEqual(snapshot)

  const patch: HostSettingsPatch = {
    "remoteAgents.allowSuperAgent": true,
    "worktrees.root": "/mnt/worktrees",
    "worktrees.cleanup.settledDays": 0,
    "terminal.defaultShell": "/bin/zsh",
  }
  const updated = await api.patchHostSettings(patch)
  expect(hostSettings.patch).toHaveBeenCalledExactlyOnceWith(patch)
  expect(updated.values.remoteAgents.allowSuperAgent).toBe(true)
  expect(updated.values.worktrees.root).toBe("/mnt/worktrees")
  expect(updated.values.worktrees.cleanup.settledDays).toBe(0)
  expect(updated.values.terminal.defaultShell).toBe("/bin/zsh")

  hostSettings.patch.mockRejectedValueOnce(new Error("Directory is not writable"))
  await expect(api.patchHostSettings({ "worktrees.root": "/mnt/readonly" })).rejects.toThrow("Directory is not writable")

  await expect(api.chooseHostSettingDirectory("terminal.defaultShell")).rejects.toThrow("does not accept a directory selection")
  await expect(api.chooseHostSettingDirectory("unknown.key" as never)).rejects.toThrow("Unknown host setting key")

  fromWebContents.mockReturnValue(window)
  showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: ["/mnt/worktrees"] })
  await expect(api.chooseHostSettingDirectory("worktrees.root")).resolves.toBe("/mnt/worktrees")
  expect(showOpenDialog).toHaveBeenCalledWith(window, {
    title: "Worktree root directory",
    defaultPath: snapshot.context.defaultWorktreeRoot,
    properties: ["openDirectory", "createDirectory"],
  })
  showOpenDialog.mockResolvedValueOnce({ canceled: true, filePaths: [] })
  await expect(api.chooseHostSettingDirectory("worktrees.root")).resolves.toBeNull()
})

test("notification preferences validate all fields and report permission state", async () => {
  const preferences = { enabled: true, taskCompleted: false, taskNeedsInput: true }
  const notifications = { get: vi.fn(() => preferences), set: vi.fn(() => preferences) }
  const { api } = await setup({ notifications })
  for (const value of [true, null, {}, { enabled: true }, { ...preferences, taskCompleted: "false" }, { ...preferences, taskNeedsInput: 1 }]) {
    await expect(api.setNotifications(value as never)).rejects.toThrow()
  }
  expect(notifications.set).not.toHaveBeenCalled()
  await expect(api.getNotifications()).resolves.toEqual(preferences)
  await expect(api.setNotifications(preferences)).resolves.toEqual(preferences)
  expect(notifications.set).toHaveBeenCalledExactlyOnceWith(preferences)
  notifications.set.mockImplementationOnce(() => { throw new Error("Could not save notifications") })
  await expect(api.setNotifications(preferences)).rejects.toThrow("Could not save notifications")
  checkNotificationAccess.mockResolvedValueOnce("default")
  await expect(api.getNotificationPermission!()).resolves.toBe("default")
  requestNotificationAccess.mockResolvedValueOnce("granted")
  await expect(api.requestNotificationPermission!()).resolves.toBe("granted")
  isSupported.mockReturnValueOnce(false)
  await expect(api.getNotificationPermission!()).resolves.toBe("unsupported")
})

test("local Agent, startup, and Keep Awake settings validate writes and broadcast state", async () => {
  const controller = { state: { enabled: true, status: "running" as const }, setEnabled: vi.fn(async () => ({ enabled: false, status: "stopped" as const })) }
  const keepAwake = {
    get: vi.fn(async () => ({ agent: false, remoteControl: false })),
    set: vi.fn(async (patch: { agent?: boolean; remoteControl?: boolean }) => ({ agent: patch.agent ?? false, remoteControl: patch.remoteControl ?? false })),
  }
  const { api } = await setup({ controller, keepAwake })

  const changed = vi.fn()
  api.onChanged(changed)
  await expect(api.get()).resolves.toEqual(controller.state)
  await expect(api.setLocalAgentEnabled("false" as never)).rejects.toThrow("Local Agent setting must be a boolean")
  expect(controller.setEnabled).not.toHaveBeenCalled()
  await expect(api.setLocalAgentEnabled(false)).resolves.toEqual({ enabled: false, status: "stopped" })
  publishLocalAgentState({ enabled: false, status: "stopped" }, getMainIpc())
  await vi.waitFor(() => expect(changed).toHaveBeenCalledExactlyOnceWith({ enabled: false, status: "stopped" }))

  await expect(api.setLaunchAtStartup("true" as never)).rejects.toThrow("Launch at startup setting must be a boolean")
  expect(setLaunchAtStartup).not.toHaveBeenCalled()
  vi.mocked(getLaunchAtStartup).mockReturnValue({ available: true, enabled: false })
  await expect(api.getLaunchAtStartup()).resolves.toEqual({ available: true, enabled: false })
  vi.mocked(setLaunchAtStartup).mockReturnValue({ available: true, enabled: true })
  await expect(api.setLaunchAtStartup(true)).resolves.toEqual({ available: true, enabled: true })
  vi.mocked(setLaunchAtStartup).mockImplementation(() => { throw new Error("Login item update failed") })
  await expect(api.setLaunchAtStartup(false)).rejects.toThrow("Login item update failed")

  await expect(api.setKeepAwake("true" as never)).rejects.toThrow("Keep Awake settings must contain boolean preferences")
  await expect(api.setKeepAwake({} as never)).rejects.toThrow("Keep Awake settings must contain boolean preferences")
  await expect(api.setKeepAwake({ agent: "true" } as never)).rejects.toThrow("Keep Awake settings must contain boolean preferences")
  await expect(api.setKeepAwake({ unknown: true } as never)).rejects.toThrow("Keep Awake settings must contain boolean preferences")
  expect(keepAwake.set).not.toHaveBeenCalled()
  await expect(api.getKeepAwake()).resolves.toEqual({ agent: false, remoteControl: false })
  await expect(api.setKeepAwake({ agent: true })).resolves.toEqual({ agent: true, remoteControl: false })
  keepAwake.set.mockImplementationOnce(() => { throw new Error("Could not save Keep Awake") })
  await expect(api.setKeepAwake({ remoteControl: false })).rejects.toThrow("Could not save Keep Awake")
  keepAwake.get.mockImplementationOnce(() => { throw new Error("Invalid Keep Awake settings") })
  await expect(api.getKeepAwake()).rejects.toThrow("Invalid Keep Awake settings")
})

test("privacy screen settings validate booleans and report persistence failures", async () => {
  const privacyScreen = {
    get: vi.fn(() => ({ enabled: false })),
    setEnabled: vi.fn((enabled: boolean) => ({ enabled })),
  }
  const { api } = await setup({ privacyScreen })
  await expect(api.getPrivacyScreen!()).resolves.toEqual({ enabled: false })
  await expect(api.setPrivacyScreen!("true" as never)).rejects.toThrow("Privacy screen setting must be a boolean")
  expect(privacyScreen.setEnabled).not.toHaveBeenCalled()
  await expect(api.setPrivacyScreen!(true)).resolves.toEqual({ enabled: true })
  privacyScreen.setEnabled.mockImplementationOnce(() => { throw new Error("Could not save privacy screen") })
  await expect(api.setPrivacyScreen!(false)).rejects.toThrow("Could not save privacy screen")
})

test("automatic update and Linux keyring settings validate writes, report failures, and handle unavailability", async () => {
  const unavailable = (await setup()).api
  await expect(unavailable.setPauseUpdatesOnMetered(false)).rejects.toThrow("Automatic update settings are unavailable")
  await expect(unavailable.getLinuxKeyring!()).rejects.toThrow("Linux keyring settings are unavailable")
  await expect(unavailable.setLinuxKeyring!(false)).rejects.toThrow("Linux keyring settings are unavailable")
  await Promise.all(closers.splice(0).map(fn => fn()))
  resetDesktopIpc(); ipcMain.removeAllListeners()

  const base = { enabled: true, pauseOnMetered: true, installOnQuit: true, installSource: "desktop_installer" as const }
  const updates = {
    get: vi.fn(() => base),
    setEnabled: vi.fn((enabled: boolean) => ({ ...base, enabled })),
    setPauseOnMetered: vi.fn((pauseOnMetered: boolean) => ({ ...base, pauseOnMetered })),
    setInstallOnQuit: vi.fn((installOnQuit: boolean) => ({ ...base, installOnQuit })),
  }
  const linuxKeyring = {
    get: vi.fn(() => ({ useSystemKeyring: true, restartRequired: false })),
    setUseSystemKeyring: vi.fn((useSystemKeyring: boolean) => ({ useSystemKeyring, restartRequired: !useSystemKeyring })),
  }
  const { api } = await setup({ updates, linuxKeyring })

  await expect(api.setAutoDownloadUpdates("false" as never)).rejects.toThrow("Automatic update setting must be a boolean")
  for (const invalid of [undefined, "false", null, 0, {}]) {
    await expect(api.setPauseUpdatesOnMetered(invalid as never)).rejects.toThrow("Metered network update setting must be a boolean")
  }
  await expect(api.setInstallUpdatesOnQuit!("false" as never)).rejects.toThrow("Install updates on quit setting must be a boolean")
  expect(updates.setEnabled).not.toHaveBeenCalled()
  expect(updates.setPauseOnMetered).not.toHaveBeenCalled()

  await expect(api.getAutoDownloadUpdates()).resolves.toEqual(base)
  await expect(api.setAutoDownloadUpdates(false)).resolves.toEqual({ ...base, enabled: false })
  await expect(api.setPauseUpdatesOnMetered(false)).resolves.toEqual({ ...base, pauseOnMetered: false })
  await expect(api.setInstallUpdatesOnQuit!(false)).resolves.toEqual({ ...base, installOnQuit: false })
  updates.setEnabled.mockImplementationOnce(() => { throw new Error("Could not save automatic updates") })
  await expect(api.setAutoDownloadUpdates(true)).rejects.toThrow("Could not save automatic updates")
  updates.setPauseOnMetered.mockImplementationOnce(() => { throw new Error("Could not save metered update preference") })
  await expect(api.setPauseUpdatesOnMetered(true)).rejects.toThrow("Could not save metered update preference")
  updates.get.mockImplementationOnce(() => { throw new Error("Invalid automatic update settings") })
  await expect(api.getAutoDownloadUpdates()).rejects.toThrow("Invalid automatic update settings")

  await expect(api.setLinuxKeyring!("false" as never)).rejects.toThrow("Linux keyring setting must be a boolean")
  expect(linuxKeyring.setUseSystemKeyring).not.toHaveBeenCalled()
  await expect(api.getLinuxKeyring!()).resolves.toEqual({ useSystemKeyring: true, restartRequired: false })
  await expect(api.setLinuxKeyring!(false)).resolves.toEqual({ useSystemKeyring: false, restartRequired: true })
  linuxKeyring.setUseSystemKeyring.mockImplementationOnce(() => { throw new Error("Could not save Linux keyring preference") })
  await expect(api.setLinuxKeyring!(true)).rejects.toThrow("Could not save Linux keyring preference")
})
