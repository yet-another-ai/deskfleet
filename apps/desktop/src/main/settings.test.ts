import { EventEmitter } from "node:events"
import type { BrowserWindow } from "electron"
import { afterEach, beforeEach, expect, test, vi } from "vitest"
import type { LocalAgentController } from "./local-agent-controller.ts"
import type { KeepAwakeController } from "./keep-awake.ts"
import type { NotificationSettingsController } from "./notification-settings.ts"
import type { WorktreeRootSettingsController } from "./worktree-root-settings.ts"
import type { RemoteAgentSettingsController } from "./remote-agent-settings.ts"
import { defaultWorktreePreferences } from "@deskfleet/protocol/worktree-preferences"
import { BUNDLED_RENDERER_URL } from "../shared/renderer-security.ts"
import type { DesktopIpcBridge } from "../shared/ipc-events.ts"
import { createDesktopRendererClient } from "../renderer/src/desktop-api.ts"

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
import { getLaunchAtStartup, setLaunchAtStartup } from "./launch-at-startup.ts"
import { attachMainRenderer, resetDesktopIpc } from "./ipc.ts"
import { installSettings, publishLocalAgentState } from "./settings.ts"

const closers: Array<() => void> = []
beforeEach(() => {
  vi.clearAllMocks()
  isSupported.mockReturnValue(true)
  checkNotificationAccess.mockResolvedValue(null)
  requestNotificationAccess.mockResolvedValue(null)
})
afterEach(() => {
  for (const stop of closers.splice(0)) stop()
  resetDesktopIpc()
  ipcMain.removeAllListeners()
})

function setup(...args: Parameters<typeof installSettings>) {
  closers.push(installSettings(...args))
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

const empty = {} as never

test("worktree cleanup settings validate destructive preferences before persistence", async () => {
  const preferences = defaultWorktreePreferences()
  const worktrees = { getPreferences: vi.fn(async () => preferences), setPreferences: vi.fn(async () => preferences) }
  const { api } = setup(empty, empty, empty, worktrees as unknown as WorktreeRootSettingsController)
  for (const value of [null, {}, { ...preferences, cleanup: {} }, { ...preferences, cleanup: { ...preferences.cleanup, archived: "true" } }, { ...preferences, cleanup: { ...preferences.cleanup, inactiveDays: 0 } }]) {
    await expect(api.setWorktreePreferences(value as never)).rejects.toThrow()
  }
  expect(worktrees.setPreferences).not.toHaveBeenCalled()
  await expect(api.getWorktreePreferences()).resolves.toEqual(preferences)
  await expect(api.setWorktreePreferences(preferences)).resolves.toEqual(preferences)
  expect(worktrees.setPreferences).toHaveBeenCalledExactlyOnceWith(preferences)
})

test("remote Agent consent validates permissions before persistence", async () => {
  const value = { allowSuperAgent: true, allowRead: false, allowOperate: false, allowSessions: false, allowWorkspaces: false, allowLocalCrossWorkspace: true }
  const remote = { get: vi.fn(async () => value), set: vi.fn(async () => value) }
  const { api } = setup(empty, empty, empty, empty, undefined, remote as unknown as RemoteAgentSettingsController)
  for (const invalid of [null, true, {}, { allowRead: true }, { ...value, allowSuperAgent: "true" }, { ...value, allowOperate: "true" }, { ...value, allowSessions: "true" }, { ...value, allowWorkspaces: "true" }, { ...value, allowLocalCrossWorkspace: "true" }, { ...value, teamId: "other" }]) {
    await expect(api.setRemoteAgentSettings(invalid as never)).rejects.toThrow()
  }
  expect(remote.set).not.toHaveBeenCalled()
  await expect(api.getRemoteAgentSettings()).resolves.toEqual(value)
  await expect(api.setRemoteAgentSettings(value)).resolves.toEqual(value)
  expect(remote.set).toHaveBeenCalledExactlyOnceWith(value)
})

test("worktree root settings validate paths and use a local folder chooser", async () => {
  const state = { root: null, defaultRoot: "/home/user/.deskfleet/machine/session-worktrees" }
  const worktrees = { get: vi.fn(async () => state), set: vi.fn(async (root: string | null) => ({ ...state, root })) }
  const { api, window } = setup(empty, empty, empty, worktrees as unknown as WorktreeRootSettingsController)
  for (const value of [undefined, true, 42, {}, ["/mnt/worktrees"]]) {
    await expect(api.setWorktreeRoot(value as never)).rejects.toThrow()
  }
  expect(worktrees.set).not.toHaveBeenCalled()
  await expect(api.getWorktreeRoot()).resolves.toEqual(state)
  await expect(api.setWorktreeRoot("/mnt/worktrees")).resolves.toEqual({ ...state, root: "/mnt/worktrees" })
  await expect(api.setWorktreeRoot(null)).resolves.toEqual(state)
  worktrees.set.mockRejectedValueOnce(new Error("Directory is not writable"))
  await expect(api.setWorktreeRoot("/mnt/readonly")).rejects.toThrow("Directory is not writable")
  fromWebContents.mockReturnValue(window)
  showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: ["/mnt/worktrees"] })
  await expect(api.chooseWorktreeRoot()).resolves.toBe("/mnt/worktrees")
  expect(showOpenDialog).toHaveBeenCalledWith(window, {
    title: "Worktree root directory", defaultPath: state.defaultRoot, properties: ["openDirectory", "createDirectory"],
  })
  worktrees.set.mockClear()
  showOpenDialog.mockResolvedValueOnce({ canceled: true, filePaths: [] })
  await expect(api.chooseWorktreeRoot()).resolves.toBeNull()
  expect(worktrees.set).not.toHaveBeenCalled()
})

test("notification preferences validate all fields and report permission state", async () => {
  const preferences = { enabled: true, taskCompleted: false, taskNeedsInput: true }
  const notifications = { get: vi.fn(() => preferences), set: vi.fn(() => preferences) }
  const { api } = setup(empty, empty, notifications as unknown as NotificationSettingsController, empty)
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
  const keepAwake = { get: vi.fn(() => ({ enabled: false })), setEnabled: vi.fn((enabled: boolean) => ({ enabled })) }
  const { api } = setup(controller as unknown as LocalAgentController, keepAwake as unknown as KeepAwakeController, empty, empty)

  const changed = vi.fn()
  api.onChanged(changed)
  await expect(api.get()).resolves.toEqual(controller.state)
  await expect(api.setLocalAgentEnabled("false" as never)).rejects.toThrow("Local Agent setting must be a boolean")
  expect(controller.setEnabled).not.toHaveBeenCalled()
  await expect(api.setLocalAgentEnabled(false)).resolves.toEqual({ enabled: false, status: "stopped" })
  publishLocalAgentState({ enabled: false, status: "stopped" })
  await vi.waitFor(() => expect(changed).toHaveBeenCalledExactlyOnceWith({ enabled: false, status: "stopped" }))

  await expect(api.setLaunchAtStartup("true" as never)).rejects.toThrow("Launch at startup setting must be a boolean")
  expect(setLaunchAtStartup).not.toHaveBeenCalled()
  vi.mocked(getLaunchAtStartup).mockReturnValue({ available: true, enabled: false })
  await expect(api.getLaunchAtStartup()).resolves.toEqual({ available: true, enabled: false })
  vi.mocked(setLaunchAtStartup).mockReturnValue({ available: true, enabled: true })
  await expect(api.setLaunchAtStartup(true)).resolves.toEqual({ available: true, enabled: true })
  vi.mocked(setLaunchAtStartup).mockImplementation(() => { throw new Error("Login item update failed") })
  await expect(api.setLaunchAtStartup(false)).rejects.toThrow("Login item update failed")

  await expect(api.setKeepAwake("true" as never)).rejects.toThrow("Keep Awake setting must be a boolean")
  expect(keepAwake.setEnabled).not.toHaveBeenCalled()
  await expect(api.getKeepAwake()).resolves.toEqual({ enabled: false })
  await expect(api.setKeepAwake(true)).resolves.toEqual({ enabled: true })
  keepAwake.setEnabled.mockImplementationOnce(() => { throw new Error("Could not save Keep Awake") })
  await expect(api.setKeepAwake(false)).rejects.toThrow("Could not save Keep Awake")
  keepAwake.get.mockImplementationOnce(() => { throw new Error("Invalid Keep Awake settings") })
  await expect(api.getKeepAwake()).rejects.toThrow("Invalid Keep Awake settings")
})

test("automatic update and Linux keyring settings validate writes, report failures, and handle unavailability", async () => {
  const unavailable = setup(empty, empty, empty, empty).api
  await expect(unavailable.setPauseUpdatesOnMetered(false)).rejects.toThrow("Automatic update settings are unavailable")
  await expect(unavailable.getLinuxKeyring!()).rejects.toThrow("Linux keyring settings are unavailable")
  await expect(unavailable.setLinuxKeyring!(false)).rejects.toThrow("Linux keyring settings are unavailable")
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
  const { api } = setup(empty, empty, empty, empty, updates, undefined, linuxKeyring)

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
