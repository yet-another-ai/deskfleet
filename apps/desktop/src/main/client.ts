import { installCentralAccount, installDesktopProtocol } from "./central-account.ts"
import { installFiles } from "./files.ts"
import { installLocalChannels } from "./local-channels.ts"
import { installMuxChannels } from "./mux-channels.ts"
import { installLocalApplications } from "./applications.ts"
import { installNetworkDiagnostics } from "./network-diagnostics.ts"
import { installSpeech } from "./speech.ts"
import { bundledDshRuntime, configureDshRuntime, electronDshHost, sourceDshRuntime } from "@deskfleet/dsh-runtime"
import { app, dialog, powerMonitor, powerSaveBlocker } from "electron"
import { openLocalNetworkSettings, requestLocalNetworkAccess } from "@deskfleet/native"
import { join } from "node:path"
import { prepareAuv } from "./auv.ts"
import { AuvPermissionsController } from "./auv-permissions-controller.ts"
import {
  createDesktopAccountContainer,
  createDesktopCoreContainer,
} from "./core/containers.ts"
import { desktopDaemonDirectory, desktopWorkspaceDirectory } from "./daemon-directory.ts"
import { AppearanceSettingsController } from "./appearance-settings.ts"
import { installAppearance } from "./appearance.ts"
import { installDesktopMediaIpc } from "./desktop-media.ts"
import { installNativeDesktop } from "./native-desktop.ts"
import { getMainIpc, getWindowIpc } from "./ipc.ts"
import { keepRunningInBackground } from "./lifecycle.ts"
import { startAppImageRestart } from "./appimage-restart.ts"
import { KeepAwakeController } from "./keep-awake.ts"
import { refreshLaunchAtStartup } from "./launch-at-startup.ts"
import { configureLinuxPasswordStore, LinuxKeyringSettingsController } from "./linux-keyring-settings.ts"
import { LocalAgentController } from "./local-agent-controller.ts"
import type { HttpCentralClient } from "@deskfleet/client/http-central"
import { createLocalAgentRuntime, type HostedLocalAgentRuntime } from "./local-agent-runtime.ts"
import { establishedDesktopProfile, OnboardingController } from "./onboarding-controller.ts"
import { installOnboarding } from "./onboarding.ts"
import { NotificationSettingsController } from "./notification-settings.ts"
import { DesktopNotifications } from "./notifications.ts"
import { TaskNotificationMonitor } from "@deskfleet/client/task-notification-monitor"
import { installSettings, publishLocalAgentState } from "./settings.ts"
import { HostSettingsController } from "./core/host-settings-controller.ts"
import { configureApplicationDisplay } from "./application-display.ts"
import {
  installRendererDownloadGuard,
  installRendererPermissions,
  installRendererProtocol,
  registerRendererScheme,
} from "./renderer-protocol.ts"
import { createTray, destroyTray, setTrayUpdateVersion } from "./tray.ts"
import type { UpdateController } from "./update-controller.ts"
import { UpdateSettingsController } from "./update-settings.ts"
import { installUpdates, resolveDesktopInstallSource } from "./updates.ts"
import { installWindowsDesktopService } from "./windows-desktop-service.ts"
import { hideMainWindow, openMainWindowNotificationSession, showMainWindow, showStartupWindow } from "./windows.ts"
import { t } from "./i18n.ts"
import { applicationExitPromptChangedEvent } from "../shared/ipc-events.ts"
import { installApplication } from "./application.ts"
import { ExitPromptController } from "./core/exit-prompt-controller.ts"
import { installGoogleTag } from "./google-tag.ts"

function startDesktopClient(): void {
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
  // Pass original process.argv so internal commandLine.appendSwitch() entries
  // (such as --password-store=basic) do not stick across restarts, and route
  // Linux AppImages through the supervisor instead of the ephemeral mount path.
  const relaunch = process.platform === "linux" && process.env.APPIMAGE
    ? () => startAppImageRestart(process.env.APPIMAGE!, process.argv.slice(1), process.env)
    : () => app.relaunch({ args: process.argv.slice(1) })
  const lifecycle = keepRunningInBackground(app, hideMainWindow, relaunch)
  let localRuntime: HostedLocalAgentRuntime | undefined
  let activeCentral: HttpCentralClient | undefined
  const exitPrompt = new ExitPromptController({
    registrations: () => localRuntime?.registrations,
    central: () => activeCentral,
    showWindow: () => showMainWindow(lifecycle),
    continuePrompt: () => t("exitPrompt.continuePrompt"),
    publish: prompt => { void getMainIpc().emit(applicationExitPromptChangedEvent, prompt) },
  })
  installApplication(lifecycle, getMainIpc(), {
    requestRestart: async () => { if (await exitPrompt.confirmOrPrompt("restart")) await lifecycle.restart() },
    exit: exitPrompt,
  })
  let initialized = false
  let startupVisible = false
  let initialHash = ""
  let startupTimer: ReturnType<typeof setTimeout> | undefined
  const show = (hash: string): void => {
    if (initialized) void showMainWindow(lifecycle, hash)
    else {
      if (hash) initialHash = hash
      if (startupVisible) showStartupWindow(lifecycle, true)
    }
  }
  let updates: UpdateController | undefined
  let userQuit = false
  let quittingForUpdate = false
  let relaunchOnExit = false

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
    installAppearance(new AppearanceSettingsController(join(app.getPath("userData"), "appearance.json")))
    installRendererProtocol()
    app.on("activate", reopen)
    createTray({
      show: reopen,
      quit: () => {
        void exitPrompt.confirmOrPrompt(updates?.canInstallOnQuit() ? "quitAndUpdate" : "quit")
          .then(confirmed => { if (confirmed) { userQuit = true; lifecycle.quit() } })
          .catch(error => { console.error(error); userQuit = true; lifecycle.quit() })
      },
    })
    if (process.platform === "darwin") {
      startupTimer = setTimeout(() => {
        startupVisible = true
        showStartupWindow(lifecycle)
      }, 1000)
    }
    installRendererDownloadGuard()
    installRendererPermissions()
    // The dev runner, service managers, and session shutdown stop the client with
    // signals. Electron's own handlers, installed during startup, request an
    // ordinary quit that the tray lifecycle blocks; registering after ready
    // replaces them.
    const abortQuitUpdate = (): void => {
      userQuit = false
      exitPrompt.abort()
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
      mainIpc: getMainIpc(),
      windowIpc: getWindowIpc(),
      createKeepAwake: () => new KeepAwakeController(join(userData, "keep-awake.json"), powerSaveBlocker),
      createGoogleTag: () => installGoogleTag(),
      createDesktopMedia: () => installDesktopMediaIpc(),
      createWindowsDesktopService: () => installWindowsDesktopService(),
      prepareAuvBinary: () => auvPath,
      // AUV's Portal identity and consent are a Linux desktop concern.
      createAuvPermissions: auvBinary => process.platform === "linux" ? new AuvPermissionsController(auvBinary) : undefined,
      createLocalAgent: auvBinary => {
        localRuntime = createLocalAgentRuntime({
          directory: daemonDirectory,
          workspaceDirectory,
          auvPath: auvBinary,
        })
        return new LocalAgentController(join(userData, "settings.json"), localRuntime, publishLocalAgentState)
      },
      createOnboarding: ({ localAgent, windowsDesktopService, auv }) => {
        const onboarding = new OnboardingController({
          path: join(userData, "onboarding.json"),
          platform: process.platform,
          localAgent,
          windowsDesktopService,
          auv,
          localNetwork: { request: requestLocalNetworkAccess, openSettings: openLocalNetworkSettings },
          established: () => establishedDesktopProfile(userData),
        })
        installOnboarding(onboarding)
        return onboarding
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
        () => app.exit(0),
        (error: unknown) => { console.error(error); app.exit(1) },
      )
    })

    // Stage 1: start DesktopCoreContainer (Keep Awake + hosted local daemon) BEFORE
    // DesktopAccountContainer accesses Electron safeStorage.
    await core.start()
    if (lifecycle.quitting) return

    // Stage 2: start DesktopAccountContainer (CentralAccount + account-scoped peers/plugins).
    let notificationSettings!: NotificationSettingsController
    const account = createDesktopAccountContainer({
      core,
      openCentralAccount: async ctx => {
        activeCentral = await installCentralAccount({ ctx })
        return activeCentral
      },
      createNativeDesktop: central => installNativeDesktop(central),
      installLocalApplications: central => installLocalApplications(central),
      installNetworkDiagnostics: central => installNetworkDiagnostics(central),
      createSpeech: () => installSpeech(),
      createFiles: central => installFiles(central),
      createLocalChannels: central => installLocalChannels(central),
      createMuxChannels: central => installMuxChannels(central),
      createNotifications: central => {
        notificationSettings = new NotificationSettingsController(join(userData, "notifications.json"))
        const notifications = new DesktopNotifications(
          notificationSettings,
          event => void openMainWindowNotificationSession(lifecycle, event),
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
      createUpdatesAndSettings: async ({ keepAwake, localAgent }) => {
        const installedUpdates = await installUpdates(lifecycle, closeServices, state => {
          setTrayUpdateVersion(state.status === "downloaded" && state.installOnQuit && state.version ? state.version : null)
        }, getMainIpc(), () => exitPrompt.confirmOrPrompt("restart"))

        const updateSettings = new UpdateSettingsController(
          join(userData, "updates.json"),
          state => installedUpdates.setDownloadPreferences(state.enabled, state.pauseOnMetered, state.installOnQuit),
          resolveDesktopInstallSource(),
        )
        const linuxKeyring = process.platform === "linux"
          ? new LinuxKeyringSettingsController(linuxKeyringPath, appliedUseSystemKeyring, overriddenExternally)
          : undefined
        installSettings(
          localAgent,
          keepAwake,
          notificationSettings,
          new HostSettingsController(
            daemonDirectory,
            workspaceDirectory === daemonDirectory ? daemonDirectory : join(workspaceDirectory, "worktrees"),
          ),
          updateSettings,
          linuxKeyring,
        )
        try { updateSettings.get() } catch (error) { console.error(error) }
        return installedUpdates
      },
    })

    await account.start()
    updates = account.updates()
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

// A second launch focuses the running client instead of adding another tray icon.
if (app.requestSingleInstanceLock()) {
  startDesktopClient()
} else {
  app.quit()
}
