import { createContext } from "@moeru/eventa"
import { createClientContainer } from "@deskfleet/client/core/container"
import type { DeskfleetDesktopApi } from "@deskfleet/client/desktop-api"
import type { HttpCentralClient } from "@deskfleet/client/http-central"
import { defineClientPlugin, pluginClientEventaKey } from "@deskfleet/client/sdk/index"
import { invoke, peek } from "injeca"
import { expect, test, vi } from "vitest"
import { centralApiSdkKey, defineDesktopMainPlugin, pluginMainEventaKey } from "../sdk/index.ts"
import { httpCentralSystemKey } from "../sdk/system/index.ts"
import type { AppearanceSettingsController } from "./appearance-settings.ts"
import { createDesktopAccountContainer, createDesktopCoreContainer } from "./containers.ts"
import type { HostSettingsController } from "./host-settings-controller.ts"
import type { MainIpcContext } from "./ipc.ts"
import type { KeepAwakeController } from "./keep-awake.ts"
import {
  exitPromptCoreKey,
  filesCoreKey,
  keepAwakeCoreKey,
  notificationSettingsCoreKey,
  settingsCoreKey,
} from "./keys.ts"
import type { BackgroundLifecycle } from "./lifecycle.ts"
import type { LocalAgentController } from "./local-agent-controller.ts"
import type { NotificationSettingsController } from "./notification-settings.ts"
import type { OnboardingController } from "./onboarding-controller.ts"
import type { UpdateController } from "./update-controller.ts"
import type { UpdateSettingsController } from "./update-settings.ts"

vi.mock("electron", () => ({ ipcMain: {} }))

const stubLifecycle: BackgroundLifecycle = {
  quitting: false,
  quit() {},
  restart() {},
  setInstallingUpdate() {},
}

test("starts Stage 1 local daemon before Stage 2 touches CentralAccount and tears down every unit in reverse dependency order", async () => {
  const events: string[] = []
  const ipc = createContext() as unknown as MainIpcContext
  const closeUpdatesController = vi.fn()

  const core = createDesktopCoreContainer({
    lifecycle: stubLifecycle,
    mainIpc: ipc,
    windowIpc: ipc,
    bindApplication: () => {
      events.push("application:bind")
      return () => { events.push("application:unbind") }
    },
    bindAppearance: () => {
      events.push("appearance:bind")
      return {
        value: {} as unknown as AppearanceSettingsController,
        dispose: () => { events.push("appearance:unbind") },
      }
    },
    configureRendererSecurity: () => { events.push("rendererSecurity:configure") },
    createKeepAwake: () => ({
      get: () => { events.push("keepAwake:start"); return { enabled: false } },
      close: () => { events.push("keepAwake:stop") },
    }) as unknown as KeepAwakeController,
    createGoogleTag: () => ({ close: () => { events.push("googleTag:stop") } }),
    createWindowsDesktopService: () => undefined,
    prepareAuvBinary: async () => "/tmp/auv",
    createAuvPermissions: () => undefined,
    createLocalAgent: () => ({
      initialize: async () => { events.push("localAgent:initialize") },
      startIfEnabled: async () => { events.push("localAgent:startIfEnabled") },
      close: async () => { events.push("localAgent:stop") },
    }) as unknown as LocalAgentController,
    createOnboarding: () => ({
      value: {
        get: async () => ({ step: "complete", permissionSteps: [] }),
      } as unknown as OnboardingController,
      dispose: () => { events.push("onboarding:unbind") },
    }),
  })

  await core.start()
  expect(events).toEqual([
    "rendererSecurity:configure",
    "keepAwake:start",
    "application:bind",
    "appearance:bind",
    "localAgent:initialize",
    "localAgent:startIfEnabled",
  ])

  interface EchoApi {
    echo(message: string): Promise<string>
  }

  const mainEchoPlugin = defineDesktopMainPlugin("echo-tool", container => {
    invoke(container, {
      dependsOn: { central: centralApiSdkKey, eventa: pluginMainEventaKey },
      callback({ central, eventa }, { on }) {
        expect(central).toBeDefined()
        events.push("plugin:start")
        eventa.handleApi<EchoApi>({
          echo: async message => `handled:${message}`,
        })
        on("stop", () => {
          events.push("plugin:stop")
        })
      },
    })
  })

  const notificationSettingsStub = { get: () => ({ enabled: true }) } as unknown as NotificationSettingsController
  const updateSettingsStub = { get: () => { events.push("updateSettings:load"); return {} } } as unknown as UpdateSettingsController

  const account = createDesktopAccountContainer({
    core,
    openCentralAccount: async () => {
      events.push("centralAccount:open")
      return {
        dispose: async () => { events.push("centralAccount:stop") },
      } as unknown as HttpCentralClient
    },
    createNativeDesktop: () => ({ close: () => { events.push("nativeDesktop:stop") } }),
    bindLocalApplications: () => () => { events.push("localApplications:unbind") },
    bindNetworkDiagnostics: () => () => { events.push("networkDiagnostics:unbind") },
    createSpeech: () => ({ close: () => { events.push("speech:stop") } }),
    createFiles: () => ({ close: () => { events.push("files:stop") } }),
    createLocalChannels: () => ({ close: () => { events.push("localChannels:stop") } }),
    createMuxChannels: () => ({ close: () => { events.push("muxChannels:stop") } }),
    createNotificationSettings: () => notificationSettingsStub,
    createNotifications: (_central, settings) => {
      expect(settings).toBe(notificationSettingsStub)
      return { close: () => { events.push("notifications:stop") } }
    },
    createUpdates: async () => ({
      value: {
        controller: {
          start: () => {},
          close: closeUpdatesController,
          canInstallOnQuit: () => false,
          installOnQuit: async () => {},
          setDownloadPreferences: () => {},
        } as unknown as UpdateController,
        settings: updateSettingsStub,
      },
      dispose: () => { events.push("updates:unbind") },
    }),
    createHostSettings: () => ({}) as unknown as HostSettingsController,
    bindSettings: ({ notificationSettings, updateSettings }) => {
      expect(notificationSettings).toBe(notificationSettingsStub)
      expect(updateSettings).toBe(updateSettingsStub)
      events.push("settings:bind")
      return () => { events.push("settings:unbind") }
    },
    plugins: [mainEchoPlugin],
  })

  await account.start()
  expect(events).toContain("updateSettings:load")
  expect(events).toContain("settings:bind")

  // User-level main plugin is physically isolated from core private keys and system SDK keys.
  const pluginContainer = account.pluginContainers[0]!
  expect(peek(pluginContainer, keepAwakeCoreKey).kind).toBe("missing")
  expect(peek(pluginContainer, exitPromptCoreKey).kind).toBe("missing")
  expect(peek(pluginContainer, filesCoreKey).kind).toBe("missing")
  expect(peek(pluginContainer, notificationSettingsCoreKey).kind).toBe("missing")
  expect(peek(pluginContainer, settingsCoreKey).kind).toBe("missing")
  expect(peek(pluginContainer, httpCentralSystemKey).kind).toBe("missing")
  expect(account.exitPrompt()).toBeDefined()
  expect(account.updates()).toBeDefined()

  // Scoped per-container Eventa round-trip between main plugin and client plugin.
  let callEcho!: (message: string) => Promise<string>
  const clientEchoPlugin = defineClientPlugin("echo-tool", container => {
    invoke(container, {
      dependsOn: { eventa: pluginClientEventaKey },
      callback({ eventa }) {
        callEcho = eventa.invokes<EchoApi>(["echo"]).echo
      },
    })
  })
  const clientHandle = createClientContainer({
    api: { platform: "linux", locale: "en-US" } as unknown as DeskfleetDesktopApi,
    eventaContext: ipc,
    plugins: [clientEchoPlugin],
  })
  await clientHandle.start()
  expect(await callEcho("ping")).toBe("handled:ping")
  await clientHandle.dispose()

  await core.stop()

  // Container stop unbinds update IPC without closing UpdateController so beforeInstall() update handoff survives.
  expect(closeUpdatesController).not.toHaveBeenCalled()

  const pluginStopIdx = events.indexOf("plugin:stop")
  const settingsUnbindIdx = events.indexOf("settings:unbind")
  const updatesUnbindIdx = events.indexOf("updates:unbind")
  const filesStopIdx = events.indexOf("files:stop")
  const centralStopIdx = events.indexOf("centralAccount:stop")
  const onboardingUnbindIdx = events.indexOf("onboarding:unbind")
  const localAgentStopIdx = events.indexOf("localAgent:stop")
  const keepAwakeStopIdx = events.indexOf("keepAwake:stop")

  expect(pluginStopIdx).toBeGreaterThan(-1)
  expect(settingsUnbindIdx).toBeGreaterThan(-1)
  expect(updatesUnbindIdx).toBeGreaterThan(settingsUnbindIdx)
  expect(centralStopIdx).toBeGreaterThan(pluginStopIdx)
  expect(centralStopIdx).toBeGreaterThan(filesStopIdx)
  expect(centralStopIdx).toBeGreaterThan(updatesUnbindIdx)
  expect(localAgentStopIdx).toBeGreaterThan(onboardingUnbindIdx)
  expect(keepAwakeStopIdx).toBeGreaterThan(centralStopIdx)
  expect(keepAwakeStopIdx).toBeGreaterThan(localAgentStopIdx)
  expect(events).toContain("localApplications:unbind")
  expect(events).toContain("networkDiagnostics:unbind")
  expect(events).toContain("application:unbind")
  expect(events).toContain("appearance:unbind")

  await core.dispose()
})

test("stopping Stage 1 while Stage 2 waits on a locked keyring aborts Stage 2 without hanging shutdown", async () => {
  const events: string[] = []
  const ipc = createContext() as unknown as MainIpcContext
  const lockedKeyring = Promise.withResolvers<HttpCentralClient>()
  const lateDispose = vi.fn()

  const core = createDesktopCoreContainer({
    lifecycle: stubLifecycle,
    mainIpc: ipc,
    windowIpc: ipc,
    createKeepAwake: () => ({
      get: () => ({ enabled: false }),
      close: () => { events.push("keepAwake:stop") },
    }) as unknown as KeepAwakeController,
    createGoogleTag: () => ({ close: () => {} }),
    createWindowsDesktopService: () => undefined,
    prepareAuvBinary: async () => "/tmp/auv",
    createAuvPermissions: () => undefined,
    createLocalAgent: () => ({
      initialize: async () => {},
      startIfEnabled: async () => { events.push("localAgent:started") },
      close: async () => { events.push("localAgent:stop") },
    }) as unknown as LocalAgentController,
    createOnboarding: () => ({
      value: {
        get: async () => ({ step: "complete", permissionSteps: [] }),
      } as unknown as OnboardingController,
      dispose: () => {},
    }),
  })

  await core.start()
  expect(events).toEqual(["localAgent:started"])

  const account = createDesktopAccountContainer({
    core,
    openCentralAccount: () => {
      events.push("centralAccount:waiting-on-keyring")
      return lockedKeyring.promise
    },
    createNativeDesktop: () => ({ close: () => {} }),
    bindLocalApplications: () => () => {},
    bindNetworkDiagnostics: () => () => {},
    createSpeech: () => ({ close: () => {} }),
    createFiles: () => ({ close: () => {} }),
    createLocalChannels: () => ({ close: () => {} }),
    createMuxChannels: () => ({ close: () => {} }),
    createNotificationSettings: () => ({}) as unknown as NotificationSettingsController,
    createNotifications: () => ({ close: () => {} }),
    createUpdates: async () => ({ value: { controller: {} as unknown as UpdateController, settings: undefined }, dispose: () => {} }),
    createHostSettings: () => ({}) as unknown as HostSettingsController,
    bindSettings: () => () => {},
  })

  const accountStart = account.start().catch(error => error)
  await vi.waitFor(() => expect(events).toContain("centralAccount:waiting-on-keyring"))

  // User quits while the keyring dialog is still locked/unanswered.
  await core.stop()
  expect(events).toEqual([
    "localAgent:started",
    "centralAccount:waiting-on-keyring",
    "localAgent:stop",
    "keepAwake:stop",
  ])

  // If safeStorage settles after shutdown started, the late client is immediately disposed.
  lockedKeyring.resolve({ dispose: lateDispose } as unknown as HttpCentralClient)
  await accountStart
  await vi.waitFor(() => expect(lateDispose).toHaveBeenCalledOnce())
  await core.dispose()
})
