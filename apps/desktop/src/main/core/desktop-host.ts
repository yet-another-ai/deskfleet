import { bundledDshRuntime, configureDshRuntime, electronDshHost, sourceDshRuntime } from "@deskfleet/dsh-runtime"
import { app, dialog, powerMonitor } from "electron"
import { join } from "node:path"
import { startAppImageRestart } from "./appimage-restart.ts"
import { configureApplicationDisplay } from "./application-display.ts"
import { prepareAuv } from "./auv.ts"
import { registerDesktopProtocol } from "./central-account.ts"
import { createDesktopAccountContainer, createDesktopCoreContainer } from "./containers.ts"
import { desktopDaemonDirectory, desktopWorkspaceDirectory } from "./daemon-directory.ts"
import { setIncomingShareManifestHandler } from "./incoming-share.ts"
import { incomingShareEvent } from "../../shared/ipc-events.ts"
import type { ExitPrompt } from "./exit-prompt.ts"
import { t } from "./i18n.ts"
import { createDesktopIpc } from "./ipc.ts"
import { refreshLaunchAtStartup } from "./launch-at-startup.ts"
import { keepRunningInBackground } from "./lifecycle.ts"
import { configureLinuxPasswordStore } from "./linux-keyring-settings.ts"
import { registerRendererScheme } from "./renderer-protocol.ts"
import { createTray, destroyTray, setTrayUpdateVersion } from "./tray.ts"
import type { UpdateController } from "./update-controller.ts"
import { createDesktopWindows, type DesktopWindows } from "./windows.ts"

export function startDesktopHost(): void {
  // Register before Electron is ready so a launch URL is not missed.
  registerDesktopProtocol()
  const linuxKeyringPath = join(app.getPath("userData"), "linux-keyring.json")
  const { appliedUseSystemKeyring, overriddenExternally } = configureLinuxPasswordStore({
    platform: process.platform,
    path: linuxKeyringPath,
    commandLine: app.commandLine,
    env: process.env,
  })
  const dshHost = electronDshHost(process.execPath)
  configureDshRuntime(app.isPackaged
    ? bundledDshRuntime(join(process.resourcesPath, "dsh"), dshHost)
    : sourceDshRuntime(join(app.getAppPath(), "package.json"), dshHost))
  registerRendererScheme()

  const ipc = createDesktopIpc()
  const relaunch = process.platform === "linux" && process.env.APPIMAGE
    ? () => startAppImageRestart(process.env.APPIMAGE!, process.argv.slice(1), process.env)
    : () => app.relaunch({ args: process.argv.slice(1) })
  let windows: DesktopWindows | undefined
  const lifecycle = keepRunningInBackground(app, () => windows?.hideMainWindow(), relaunch)
  windows = createDesktopWindows(lifecycle, ipc)

  let exitPrompt: ExitPrompt | undefined
  let updates: UpdateController | undefined
  let initialized = false
  let startupVisible = false
  let initialHash = ""
  let startupTimer: ReturnType<typeof setTimeout> | undefined
  let userQuit = false
  let quittingForUpdate = false
  let relaunchOnExit = false

  const show = (hash: string): void => {
    if (initialized) void windows.showMainWindow(hash)
    else {
      if (hash) initialHash = hash
      if (startupVisible) windows.showStartupWindow(true)
    }
  }
  const reopen = (): void => {
    if (quittingForUpdate) { relaunchOnExit = true; updates?.close(); return }
    show("")
  }

  app.on("second-instance", reopen)

  void app.whenReady().then(async () => {
    configureApplicationDisplay(() => show("#/settings/preferences"))
    try { refreshLaunchAtStartup() } catch (error) { console.error("Could not refresh launch at startup", error) }
    app.on("activate", reopen)

    const abortQuitUpdate = (): void => { userQuit = false; exitPrompt?.abort(); updates?.close(); lifecycle.quit() }
    process.once("SIGINT", abortQuitUpdate)
    process.once("SIGTERM", abortQuitUpdate)
    powerMonitor.on("shutdown", abortQuitUpdate)

    const userData = app.getPath("userData")
    const daemonDirectory = desktopDaemonDirectory()
    const workspaceDirectory = desktopWorkspaceDirectory()
    const auvPath = prepareAuv({ isPackaged: app.isPackaged, appPath: app.getAppPath(), resourcesPath: process.resourcesPath })

    const core = createDesktopCoreContainer({
      lifecycle,
      mainIpc: ipc.mainIpc,
      windowIpc: ipc.windowIpc,
      transferMiniIpc: () => ipc.transferMiniIpc,
      attachTransferMiniRenderer: window => ipc.attachTransferMiniRenderer(window),
      remoteControlMiniIpc: () => ipc.remoteControlMiniIpc,
      attachRemoteControlMiniRenderer: window => ipc.attachRemoteControlMiniRenderer(window),
      userData,
      daemonDirectory,
      workspaceDirectory,
      auvPath,
      configureRendererSecurity: true,
      application: {
        requestRestart: async () => { if (await (exitPrompt?.confirmOrPrompt("restart") ?? true)) await lifecycle.restart() },
        exit: {
          getPrompt: () => exitPrompt?.getPrompt() ?? null,
          respond: decision => exitPrompt?.respond(decision) ?? Promise.resolve(),
        },
      },
      onAppearanceReady: () => {
        createTray({
          show: reopen,
          quit: () => {
            void Promise.resolve(exitPrompt?.confirmOrPrompt(updates?.canInstallOnQuit() ? "quitAndUpdate" : "quit") ?? true)
              .then(confirmed => { if (confirmed) { userQuit = true; lifecycle.quit() } })
              .catch(error => { console.error(error); userQuit = true; lifecycle.quit() })
          },
        })
        if (process.platform === "darwin") {
          startupTimer = setTimeout(() => { startupVisible = true; windows.showStartupWindow() }, 1000)
        }
      },
    })

    let closing: Promise<void> | undefined
    let servicesClosed = false
    const closeServices = (): Promise<void> => {
      closing ??= core.stop().then(() => { servicesClosed = true }).catch((error: unknown) => { closing = undefined; throw error })
      return closing
    }
    app.on("will-quit", (event) => {
      if (servicesClosed) return
      event.preventDefault()
      if (quittingForUpdate) return
      if (userQuit && updates?.canInstallOnQuit()) {
        quittingForUpdate = true
        destroyTray()
        app.dock?.hide()
        void updates.installOnQuit().then(async () => {
          ipc.dispose()
          if (relaunchOnExit) await relaunch()
          app.exit(0)
        }).catch((error: unknown) => { console.error(error); app.exit(1) })
        return
      }
      updates?.close()
      void closeServices().then(
        () => { ipc.dispose(); app.exit(0) },
        (error: unknown) => { console.error(error); app.exit(1) },
      )
    })

    await core.start()
    if (lifecycle.quitting) return

    const account = createDesktopAccountContainer({
      core,
      userData,
      daemonDirectory,
      workspaceDirectory,
      closeServices,
      linuxKeyring: { path: linuxKeyringPath, appliedUseSystemKeyring, overriddenExternally },
      exitPrompt: { showWindow: () => windows.showMainWindow() },
      onNotificationSession: event => void windows.openNotificationSession(event),
      onIncomingShare: () => {
        if (initialized) {
          void windows.showMainWindow().then(() => ipc.mainIpc.emit(incomingShareEvent, null))
            .catch(error => console.error("Could not show incoming share", error))
        } else {
          show("")
        }
      },
      onUpdateState: state => setTrayUpdateVersion(state.status === "downloaded" && state.installOnQuit && state.version ? state.version : null),
    })

    await account.start()
    updates = account.updates()
    exitPrompt = account.exitPrompt()
    const incomingShare = account.incomingShare()
    let importingShare: Promise<void> = Promise.resolve()
    setIncomingShareManifestHandler(manifestPath => {
      importingShare = importingShare
        .then(() => incomingShare?.importManifest(manifestPath))
        .catch(error => console.error("Could not import shared files", error))
    })
    app.once("will-quit", () => setIncomingShareManifestHandler(undefined))
    if (lifecycle.quitting) return
    initialized = true
    updates?.start()
    show(initialHash)
  }).finally(() => clearTimeout(startupTimer)).catch(async error => {
    if (lifecycle.quitting) return
    console.error("Could not start DeskFleet", error)
    const choice = await dialog.showMessageBox({
      type: "error", message: t("startup.failed"),
      buttons: [t("welcome.retry"), t("tray.quit")], defaultId: 0, cancelId: 1,
    }).catch(() => undefined)
    if (choice?.response === 0) lifecycle.restart()
    else lifecycle.quit()
  })
}
