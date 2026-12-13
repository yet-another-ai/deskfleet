import { createContext } from "@moeru/eventa"
import { createClientContainer } from "@deskfleet/client/core/container"
import type { DeskfleetDesktopApi } from "@deskfleet/client/desktop-api"
import type { HttpCentralClient } from "@deskfleet/client/http-central"
import { defineClientPlugin, pluginClientEventaKey } from "@deskfleet/client/sdk/index"
import { invoke, peek } from "injeca"
import { expect, test, vi } from "vitest"
import type { MainIpcContext } from "../ipc.ts"
import type { KeepAwakeController } from "../keep-awake.ts"
import type { BackgroundLifecycle } from "../lifecycle.ts"
import type { LocalAgentController } from "../local-agent-controller.ts"
import type { OnboardingController } from "../onboarding-controller.ts"
import type { UpdateController } from "../update-controller.ts"
import { centralApiSdkKey, defineDesktopMainPlugin, pluginMainEventaKey } from "../sdk/index.ts"
import { httpCentralSystemKey } from "../sdk/system/index.ts"
import { createDesktopAccountContainer, createDesktopCoreContainer } from "./containers.ts"
import { exitPromptCoreKey, keepAwakeCoreKey } from "./keys.ts"

vi.mock("electron", () => ({ ipcMain: {} }))

const stubLifecycle: BackgroundLifecycle = {
  quitting: false,
  quit() {},
  restart() {},
  setInstallingUpdate() {},
}

test("starts Stage 1 local daemon before Stage 2 touches CentralAccount and tears down in reverse dependency order", async () => {
  const events: string[] = []
  const ipc = createContext() as unknown as MainIpcContext

  const core = createDesktopCoreContainer({
    lifecycle: stubLifecycle,
    mainIpc: ipc,
    windowIpc: ipc,
    createKeepAwake: () => ({
      get: () => { events.push("keepAwake:start"); return { enabled: false } },
      close: () => { events.push("keepAwake:stop") },
    }) as unknown as KeepAwakeController,
    createGoogleTag: () => ({ close: () => { events.push("googleTag:stop") } }),
    createDesktopMedia: () => ({ close: () => { events.push("desktopMedia:stop") } }),
    createWindowsDesktopService: () => undefined,
    prepareAuvBinary: async () => "/tmp/auv",
    createAuvPermissions: () => undefined,
    createLocalAgent: () => ({
      initialize: async () => { events.push("localAgent:initialize") },
      startIfEnabled: async () => { events.push("localAgent:startIfEnabled") },
      close: async () => { events.push("localAgent:stop") },
    }) as unknown as LocalAgentController,
    createOnboarding: () => ({
      get: async () => ({ step: "complete", permissionSteps: [] }),
    }) as unknown as OnboardingController,
  })

  await core.start()
  expect(events).toEqual([
    "keepAwake:start",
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

  const account = createDesktopAccountContainer({
    core,
    openCentralAccount: async () => {
      events.push("centralAccount:open")
      return {
        dispose: async () => { events.push("centralAccount:stop") },
      } as unknown as HttpCentralClient
    },
    createNativeDesktop: () => ({ close: () => { events.push("nativeDesktop:stop") } }),
    installLocalApplications: () => {},
    installNetworkDiagnostics: () => {},
    createSpeech: () => ({ close: () => { events.push("speech:stop") } }),
    createFiles: () => ({ close: () => { events.push("files:stop") } }),
    createLocalChannels: () => ({ close: () => { events.push("localChannels:stop") } }),
    createMuxChannels: () => ({ close: () => { events.push("muxChannels:stop") } }),
    createNotifications: () => ({ close: () => { events.push("notifications:stop") } }),
    createUpdatesAndSettings: async () => ({
      start: () => {},
      close: () => {},
      canInstallOnQuit: () => false,
      installOnQuit: async () => {},
      setDownloadPreferences: () => {},
    }) as unknown as UpdateController,
    plugins: [mainEchoPlugin],
  })

  await account.start()

  // User-level main plugin is physically isolated from core private keys and system SDK keys.
  expect(peek(account.pluginContainers[0]!, keepAwakeCoreKey).kind).toBe("missing")
  expect(peek(account.pluginContainers[0]!, exitPromptCoreKey).kind).toBe("missing")
  expect(peek(account.pluginContainers[0]!, httpCentralSystemKey).kind).toBe("missing")
  expect(account.exitPrompt()).toBeDefined()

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

  const pluginStopIdx = events.indexOf("plugin:stop")
  const centralStopIdx = events.indexOf("centralAccount:stop")
  const localAgentStopIdx = events.indexOf("localAgent:stop")
  const keepAwakeStopIdx = events.indexOf("keepAwake:stop")

  expect(pluginStopIdx).toBeGreaterThan(-1)
  expect(centralStopIdx).toBeGreaterThan(pluginStopIdx)
  expect(keepAwakeStopIdx).toBeGreaterThan(centralStopIdx)
  expect(keepAwakeStopIdx).toBeGreaterThan(localAgentStopIdx)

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
    createDesktopMedia: () => ({ close: () => {} }),
    createWindowsDesktopService: () => undefined,
    prepareAuvBinary: async () => "/tmp/auv",
    createAuvPermissions: () => undefined,
    createLocalAgent: () => ({
      initialize: async () => {},
      startIfEnabled: async () => { events.push("localAgent:started") },
      close: async () => { events.push("localAgent:stop") },
    }) as unknown as LocalAgentController,
    createOnboarding: () => ({
      get: async () => ({ step: "complete", permissionSteps: [] }),
    }) as unknown as OnboardingController,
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
    installLocalApplications: () => {},
    installNetworkDiagnostics: () => {},
    createSpeech: () => ({ close: () => {} }),
    createFiles: () => ({ close: () => {} }),
    createLocalChannels: () => ({ close: () => {} }),
    createMuxChannels: () => ({ close: () => {} }),
    createNotifications: () => ({ close: () => {} }),
    createUpdatesAndSettings: async () => ({}) as unknown as UpdateController,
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
