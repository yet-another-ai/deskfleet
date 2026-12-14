import { bundledDshRuntime, configureDshRuntime, electronDshHost, sourceDshRuntime } from "@deskfleet/dsh-runtime"
import { TaskNotificationMonitor } from "@deskfleet/client/task-notification-monitor"
import { openLocalNetworkSettings, requestLocalNetworkAccess } from "@deskfleet/native"
import { app, dialog, powerMonitor, powerSaveBlocker } from "electron"
import { join } from "node:path"
import { AppearanceSettingsController } from "./appearance-settings.ts"
import { installAppearance } from "./appearance.ts"
import { startAppImageRestart } from "./appimage-restart.ts"
import { configureApplicationDisplay } from "./application-display.ts"
import { installApplication } from "./application.ts"
import { installLocalApplications } from "./applications.ts"
import { AuvPermissionsController } from "./auv-permissions-controller.ts"
import { prepareAuv } from "./auv.ts"
import { installCentralAccount, installDesktopProtocol } from "./central-account.ts"
import {
  createDesktopAccountContainer,
  createDesktopCoreContainer,
} from "./containers.ts"
import { desktopDaemonDirectory, desktopWorkspaceDirectory } from "./daemon-directory.ts"
import type { ExitPrompt } from "./exit-prompt.ts"
import { installFiles } from "./files.ts"
import { installGoogleTag } from "./google-tag.ts"
import { HostSettingsController } from "./host-settings-controller.ts"
import { t } from "./i18n.ts"
import { createDesktopIpc } from "./ipc.ts"
import { KeepAwakeController } from "./keep-awake.ts"
import { refreshLaunchAtStartup } from "./launch-at-startup.ts"
import { keepRunningInBackground } from "./lifecycle.ts"
import { configureLinuxPasswordStore, LinuxKeyringSettingsController } from "./linux-keyring-settings.ts"
import { LocalAgentController } from "./local-agent-controller.ts"
import { createLocalAgentRuntime } from "./local-agent-runtime.ts"
import { installLocalChannels } from "./local-channels.ts"
import { installMuxChannels } from "./mux-channels.ts"
import { installNativeDesktop } from "./native-desktop.ts"
import { installNetworkDiagnostics } from "./network-diagnostics.ts"
import { NotificationSettingsController } from "./notification-settings.ts"
import { DesktopNotifications } from "./notifications.ts"
import { establishedDesktopProfile, OnboardingController } from "./onboarding-controller.ts"
import { installOnboarding } from "./onboarding.ts"
import {
  installRendererDownloadGuard,
  installRendererPermissions,
  installRendererProtocol,
  registerRendererScheme,
} from "./renderer-protocol.ts"
import { installSettings, publishLocalAgentState } from "./settings.ts"
import { installSpeech } from "./speech.ts"
import { createTray, destroyTray, setTrayUpdateVersion } from "./tray.ts"
import type { UpdateController } from "./update-controller.ts"
import { UpdateSettingsController } from "./update-settings.ts"
import { openUpdates, resolveDesktopInstallSource } from "./updates.ts"
import { openWindowsDesktopService } from "./windows-desktop-service.ts"
import { createDesktopWindows, type DesktopWindows } from "./windows.ts"

export function startDesktopHost(): void {
  // Register before Electron is ready so a launch URL is not missed.
  installDesktopProtocol()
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
  // Pass original process.argv so internal commandLine.appendSwitch() entries
  // (such as --password-store=basic) do not stick across restarts, and route
  // Linux AppImages through the supervisor instead of the ephemeral mount path.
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
    if (quittingForUpdate) {
      relaunchOnExit = true
      updates?.close()
      return
    }
    show("")
  }

  app.on("second-instance", reopen)

  void app.whenReady().then(async () => {
    configureApplicationDisplay(() => show("#/settings/preferences"))
    try { refreshLaunchAtStartup() } catch (error) { console.error("Could not refresh launch at startup", error) }
    app.on("activate", reopen)

    // The dev runner, service managers, and session shutdown stop the client with
    // signals. Electron's own handlers, installed during startup, request an
    // ordinary quit that the tray lifecycle blocks; registering after ready
    // replaces them.
    const abortQuitUpdate = (): void => {
      userQuit = false
      exitPrompt?.abort()
      updates?.close()
      lifecycle.quit()
    }
    process.once("SIGINT", abortQuitUpdate)
    process.once("SIGTERM", abortQuitUpdate)
    // Logging out or shutting down must not wait on a client hidden in the tray.
    powerMonitor.on("shutdown", abortQuitUpdate)

    const userData = app.getPath("userData")
    const daemonDirectory = desktopDaemonDirectory()
    const workspaceDirectory = desktopWorkspaceDirectory()
    // AUV registers its Linux desktop identity in parallel with local setup;
    // the bundled binary needs that identity before agents can use it.
    const auvPath = prepareAuv({
      isPackaged: app.isPackaged,
      appPath: app.getAppPath(),
      resourcesPath: process.resourcesPath,
    })

    const core = createDesktopCoreContainer({
      lifecycle,
      mainIpc: ipc.mainIpc,
      windowIpc: ipc.windowIpc,
      bindApplication: mainIpc => installApplication(lifecycle, mainIpc, {
        requestRestart: async () => { if (await (exitPrompt?.confirmOrPrompt("restart") ?? true)) await lifecycle.restart() },
        exit: {
          getPrompt: () => exitPrompt?.getPrompt() ?? null,
          respond: decision => exitPrompt?.respond(decision) ?? Promise.resolve(),
        },
      }),
      bindAppearance: windowIpc => {
        const controller = new AppearanceSettingsController(join(userData, "appearance.json"))
        const dispose = installAppearance(controller, windowIpc)
        // Build the tray and schedule macOS startup feedback once saved locale and theme are restored.
        createTray({
          show: reopen,
          quit: () => {
            void Promise.resolve(exitPrompt?.confirmOrPrompt(updates?.canInstallOnQuit() ? "quitAndUpdate" : "quit") ?? true)
              .then(confirmed => { if (confirmed) { userQuit = true; lifecycle.quit() } })
              .catch(error => { console.error(error); userQuit = true; lifecycle.quit() })
          },
        })
        if (process.platform === "darwin") {
          startupTimer = setTimeout(() => {
            startupVisible = true
            windows.showStartupWindow()
          }, 1000)
        }
        return { value: controller, dispose }
      },
      configureRendererSecurity: () => {
        installRendererProtocol()
        installRendererDownloadGuard()
        installRendererPermissions()
      },
      createKeepAwake: () => new KeepAwakeController(join(userData, "keep-awake.json"), powerSaveBlocker),
      createGoogleTag: mainIpc => installGoogleTag(mainIpc),
      createWindowsDesktopService: mainIpc => {
        const opened = openWindowsDesktopService(mainIpc)
        return opened ? { value: opened.controller, dispose: opened.dispose } : undefined
      },
      prepareAuvBinary: () => auvPath,
      // AUV's Portal identity and consent are a Linux desktop concern.
      createAuvPermissions: auvBinary => process.platform === "linux" ? new AuvPermissionsController(auvBinary) : undefined,
      createLocalAgent: (auvBinary, mainIpc) => new LocalAgentController(
        join(userData, "settings.json"),
        createLocalAgentRuntime({
          directory: daemonDirectory,
          workspaceDirectory,
          auvPath: auvBinary,
        }),
        state => publishLocalAgentState(state, mainIpc),
      ),
      createOnboarding: ({ mainIpc, localAgent, windowsDesktopService, auv }) => {
        const onboarding = new OnboardingController({
          path: join(userData, "onboarding.json"),
          platform: process.platform,
          localAgent,
          windowsDesktopService,
          auv,
          localNetwork: { request: requestLocalNetworkAccess, openSettings: openLocalNetworkSettings },
          established: () => establishedDesktopProfile(userData),
        })
        return { value: onboarding, dispose: installOnboarding(onboarding, mainIpc) }
      },
    })

    // The hosted daemon outlives windows but not the app. Register its shutdown
    // barrier before starting Stage 1 or touching safeStorage so quits work
    // cleanly even while a locked Linux keyring waits for unlock.
    let closing: Promise<void> | undefined
    let servicesClosed = false
    const closeServices = (): Promise<void> => {
      closing ??= core.stop().then(() => {
        servicesClosed = true
      }).catch((error: unknown) => {
        closing = undefined
        throw error
      })
      return closing
    }
    app.on("will-quit", (event) => {
      // Let the updater's own quit/relaunch finish once the same shutdown barrier
      // has already completed. Ordinary exits still wait for hosted services.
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
        }).catch((error: unknown) => {
          console.error(error)
          app.exit(1)
        })
        return
      }
      updates?.close()
      void closeServices().then(
        () => { ipc.dispose(); app.exit(0) },
        (error: unknown) => { console.error(error); app.exit(1) },
      )
    })

    // Stage 1: start DesktopCoreContainer (Keep Awake + hosted local daemon) BEFORE
    // DesktopAccountContainer accesses Electron safeStorage.
    await core.start()
    if (lifecycle.quitting) return

    // Stage 2: start DesktopAccountContainer (CentralAccount + account-scoped peers/plugins).
    const account = createDesktopAccountContainer({
      core,
      openCentralAccount: ctx => installCentralAccount({ ctx }),
      exitPrompt: {
        showWindow: () => windows.showMainWindow(),
        continuePrompt: () => t("exitPrompt.continuePrompt"),
      },
      createNativeDesktop: (central, mainIpc) => installNativeDesktop(central, mainIpc),
      bindLocalApplications: (central, mainIpc) => installLocalApplications(central, mainIpc),
      bindNetworkDiagnostics: (central, mainIpc) => installNetworkDiagnostics(central, mainIpc),
      createSpeech: mainIpc => installSpeech(mainIpc),
      createFiles: (central, mainIpc) => installFiles(central, mainIpc),
      createLocalChannels: (central, mainIpc) => installLocalChannels(central, mainIpc),
      createMuxChannels: (central, mainIpc) => installMuxChannels(central, mainIpc),
      createNotificationSettings: () => new NotificationSettingsController(join(userData, "notifications.json")),
      createNotifications: (central, notificationSettings) => {
        const notifications = new DesktopNotifications(
          notificationSettings,
          event => void windows.openNotificationSession(event),
        )
        const notificationMonitor = new TaskNotificationMonitor(
          central,
          notification => notifications.notify(notification),
          console.error,
        )
        if (process.platform === "win32") app.setAppUserModelId("io.github.yet-another-ai.deskfleet")
        void notificationMonitor.start().catch(console.error)
        return {
          close() {
            notificationMonitor.close()
            notifications.close()
          },
        }
      },
      createUpdates: async ({ exitPrompt: accountExitPrompt, mainIpc }) => {
        const opened = await openUpdates(lifecycle, closeServices, state => {
          setTrayUpdateVersion(state.status === "downloaded" && state.installOnQuit && state.version ? state.version : null)
        }, mainIpc, () => accountExitPrompt.confirmOrPrompt("restart"))
        const settings = new UpdateSettingsController(
          join(userData, "updates.json"),
          state => opened.controller.setDownloadPreferences(state.enabled, state.pauseOnMetered, state.installOnQuit),
          resolveDesktopInstallSource(),
        )
        return {
          value: { controller: opened.controller, settings },
          dispose: opened.dispose,
        }
      },
      createHostSettings: () => new HostSettingsController(
        daemonDirectory,
        workspaceDirectory === daemonDirectory ? daemonDirectory : join(workspaceDirectory, "worktrees"),
      ),
      createLinuxKeyringSettings: () => process.platform === "linux"
        ? new LinuxKeyringSettingsController(linuxKeyringPath, appliedUseSystemKeyring, overriddenExternally)
        : undefined,
      bindSettings: ({ localAgent, keepAwake, notificationSettings, hostSettings, updateSettings, linuxKeyring, mainIpc }) =>
        installSettings(localAgent, keepAwake, notificationSettings, hostSettings, updateSettings, linuxKeyring, mainIpc),
    })

    await account.start()
    updates = account.updates()
    exitPrompt = account.exitPrompt()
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
