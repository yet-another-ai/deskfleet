import { EventEmitter } from "node:events"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { BrowserWindow } from "electron"
import { createClientContainer } from "@deskfleet/client/core/container"
import type { DeskfleetDesktopApi } from "@deskfleet/client/desktop-api"
import type { HttpCentralClient } from "@deskfleet/client/http-central"
import { defineClientPlugin, pluginClientEventaKey } from "@deskfleet/client/sdk/index"
import { invoke, peek } from "injeca"
import { afterEach, expect, test, vi } from "vitest"
import { createDesktopRendererClient } from "../../renderer/src/desktop-api.ts"
import { BUNDLED_RENDERER_URL } from "../../shared/renderer-security.ts"
import { centralApiSdkKey, defineDesktopMainPlugin, pluginMainEventaKey } from "../sdk/index.ts"
import { httpCentralSystemKey } from "../sdk/system/index.ts"
import { raceAbortSignal } from "./central-account.ts"
import { createDesktopAccountContainer, createDesktopCoreContainer } from "./containers.ts"
import { createDesktopIpc } from "./ipc.ts"
import { desktopPreferencesCoreKey, exitPromptCoreKey, keepAwakeCoreKey } from "./keys.ts"
import type { BackgroundLifecycle } from "./lifecycle.ts"
import type { LocalAgentRuntime } from "./local-agent-controller.ts"

const { ipcMain } = await vi.hoisted(async () => ({ ipcMain: new (await import("node:events")).EventEmitter() }))
vi.mock("electron", () => ({
  app: { isPackaged: false, getVersion: () => "0.33.0", getPreferredSystemLanguages: () => ["en-US"] },
  BrowserWindow: {}, desktopCapturer: {}, dialog: {}, globalShortcut: { register: vi.fn(), unregister: vi.fn() }, ipcMain, Menu: {}, MenuItem: {},
  nativeImage: {}, nativeTheme: { themeSource: "system" }, net: {}, Notification: { isSupported: () => false },
  powerMonitor: { on: vi.fn(), removeListener: vi.fn() }, powerSaveBlocker: { start: () => 1, stop: () => true },
  protocol: {}, safeStorage: {}, session: { defaultSession: {
    protocol: { handle: vi.fn(), unhandle: vi.fn() }, webRequest: { onBeforeSendHeaders: vi.fn() },
  } }, shell: {}, Tray: {}, WebContentsView: {},
}))

const stubLifecycle: BackgroundLifecycle = { quitting: false, quit() {}, restart() {}, setInstallingUpdate() {} }

const roots: string[] = []
afterEach(async () => {
  ipcMain.removeAllListeners()
  await Promise.all(roots.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

function stubRuntime(events: string[]): LocalAgentRuntime {
  let started = false
  const granted = { status: "granted" as const }
  const permissions = { screenCapturePermission: granted, accessibilityPermission: granted, fullDiskAccessPermission: granted }
  return {
    connect: async () => {
      if (!started) throw Object.assign(new Error("not running"), { code: "ENOENT" })
      return {
        closed: false, desktopPermissions: permissions, desktopControllers: [],
        refreshPermissions: async () => permissions, requestPermission: async () => permissions,
        shutdown: async () => { started = false }, disconnectDesktop: async () => 0, close: () => {},
      }
    },
    start: async () => { started = true; events.push("localAgent:start") },
    waitForShutdown: async () => {},
    close: async () => { started = false; events.push("localAgent:stop") },
  }
}

test("starts Stage 1 local daemon before Stage 2 touches CentralAccount and tears down every real unit in reverse order", async () => {
  const userData = await mkdtemp(join(tmpdir(), "deskfleet-containers-"))
  roots.push(userData)
  await writeFile(join(userData, "onboarding.json"), JSON.stringify({ flow: "machine-control", step: "complete" }))
  await writeFile(join(userData, "keep-awake.json"), JSON.stringify({ enabled: true }))

  const events: string[] = []
  const ipc = createDesktopIpc()

  const core = createDesktopCoreContainer({
    lifecycle: stubLifecycle, mainIpc: ipc.mainIpc,
    userData, platform: "darwin", auvPath: "/tmp/auv",
    keepAwakeNative: null,
    powerSaveBlocker: {
      start: () => { events.push("keepAwake:start"); return 1 },
      stop: () => { events.push("keepAwake:stop"); return true },
    },
    localAgentRuntime: stubRuntime(events),
  })

  await core.start()
  expect(events).toEqual(["keepAwake:start", "localAgent:start"])
  expect(JSON.parse(await readFile(join(userData, "preferences.json"), "utf8"))).toEqual({
    keepAwake: { agent: true, remoteControl: true },
    onboarding: { flow: "machine-control", step: "complete" },
  })

  interface EchoApi { echo(message: string): Promise<string> }
  const mainEchoPlugin = defineDesktopMainPlugin("echo-tool", container => {
    invoke(container, {
      dependsOn: { central: centralApiSdkKey, eventa: pluginMainEventaKey },
      callback({ central, eventa }, { on }) {
        expect(central).toBeDefined()
        events.push("plugin:start")
        eventa.handleApi<EchoApi>({ echo: async message => `handled:${message}` })
        on("stop", () => { events.push("plugin:stop") })
      },
    })
  })

  const account = createDesktopAccountContainer({
    core, userData, platform: "darwin", plugins: [mainEchoPlugin],
  })
  await account.units.central.replace({
    dependsOn: { keepAwake: keepAwakeCoreKey },
    async build({ on }) {
      events.push("centralAccount:open")
      on("stop", () => { events.push("centralAccount:stop") })
      return {
        status: async () => ({ serverUrl: "https://fleet.example", siteAdmin: false }),
        onEvent: () => () => {},
        dispose: async () => {},
      } as unknown as HttpCentralClient
    },
  })

  await account.start()

  const pluginContainer = account.pluginContainers[0]!
  expect(peek(pluginContainer, desktopPreferencesCoreKey).kind).toBe("missing")
  expect(peek(pluginContainer, keepAwakeCoreKey).kind).toBe("missing")
  expect(peek(pluginContainer, exitPromptCoreKey).kind).toBe("missing")
  expect(peek(pluginContainer, httpCentralSystemKey).kind).toBe("missing")
  expect(account.exitPrompt()).toBeDefined()
  expect(account.updates()).toBeDefined()

  const mainFrame = { url: BUNDLED_RENDERER_URL }
  const ee = new EventEmitter()
  const sender = Object.assign(ee, { mainFrame, isDestroyed: () => false, send(ch: string, p: unknown) { ee.emit("ipc-send", ch, p) } })
  ipc.attachMainRenderer({ webContents: sender } as unknown as BrowserWindow)
  const renderer = createDesktopRendererClient(
    {
      platform: "darwin", locale: "en-US", includeCentral: true,
      send: (ch, p) => { ipcMain.emit(ch, { sender, senderFrame: mainFrame }, p) },
      on: (ch, fn) => { const h = (c: string, p: unknown) => { if (c === ch) fn({}, p) }; sender.on("ipc-send", h); return () => sender.off("ipc-send", h) },
    },
    () => {},
  )
  await expect(renderer.api.settings.get()).resolves.toMatchObject({ enabled: true, status: "running" })
  await expect(renderer.api.updates!.get()).resolves.toMatchObject({ status: "disabled", currentVersion: "0.33.0" })

  let callEcho!: (message: string) => Promise<string>
  const clientEchoPlugin = defineClientPlugin("echo-tool", container => {
    invoke(container, {
      dependsOn: { eventa: pluginClientEventaKey },
      callback({ eventa }) { callEcho = eventa.invokes<EchoApi>(["echo"]).echo },
    })
  })
  const clientHandle = createClientContainer({
    api: { platform: "darwin", locale: "en-US" } as unknown as DeskfleetDesktopApi,
    eventaContext: renderer.mainEventaContext,
    plugins: [clientEchoPlugin],
  })
  await clientHandle.start()
  expect(await callEcho("ping")).toBe("handled:ping")
  await clientHandle.dispose()

  const updatesController = account.updates()!
  const closeUpdatesSpy = vi.spyOn(updatesController, "close")

  await core.stop()
  expect(closeUpdatesSpy).not.toHaveBeenCalled()
  await expect(renderer.api.settings.get()).rejects.toThrow("No handler registered for 'deskfleet:settings:get'")
  await expect(renderer.api.updates!.get()).rejects.toThrow("No handler registered for 'deskfleet:updates:get'")
  renderer.dispose()
  ipc.dispose()

  expect(events.indexOf("plugin:stop")).toBeGreaterThan(-1)
  expect(events.indexOf("centralAccount:stop")).toBeGreaterThan(events.indexOf("plugin:stop"))
  expect(events.indexOf("keepAwake:stop")).toBeGreaterThan(events.indexOf("centralAccount:stop"))
  expect(events.indexOf("keepAwake:stop")).toBeGreaterThan(events.indexOf("localAgent:stop"))

  await core.dispose()
})

test("stopping Stage 1 while Stage 2 waits on a locked keyring aborts Stage 2 without hanging shutdown", async () => {
  const userData = await mkdtemp(join(tmpdir(), "deskfleet-keyring-"))
  roots.push(userData)
  await writeFile(join(userData, "onboarding.json"), JSON.stringify({ flow: "machine-control", step: "complete" }))
  await writeFile(join(userData, "keep-awake.json"), JSON.stringify({ enabled: true }))

  const events: string[] = []
  const ipc = createDesktopIpc()
  const lockedKeyring = Promise.withResolvers<HttpCentralClient>()
  const lateDispose = vi.fn()

  const core = createDesktopCoreContainer({
    lifecycle: stubLifecycle, mainIpc: ipc.mainIpc,
    userData, platform: "linux", auvPath: "/tmp/auv",
    keepAwakeNative: null,
    powerSaveBlocker: { start: () => 1, stop: () => { events.push("keepAwake:stop"); return true } },
    localAgentRuntime: stubRuntime(events),
  })

  await core.start()
  expect(events).toEqual(["localAgent:start"])

  const account = createDesktopAccountContainer({ core, userData, platform: "linux" })
  await account.units.central.replace(async ({ on, signal }) => {
    const client = await raceAbortSignal(() => {
      events.push("centralAccount:waiting-on-keyring")
      return lockedKeyring.promise
    }, signal, late => late.dispose())
    on("stop", () => client.dispose())
    return client
  })

  const accountStart = account.start().catch(error => error)
  await vi.waitFor(() => expect(events).toContain("centralAccount:waiting-on-keyring"))

  await core.stop()
  expect(events).toEqual([
    "localAgent:start",
    "centralAccount:waiting-on-keyring",
    "localAgent:stop",
    "keepAwake:stop",
  ])

  lockedKeyring.resolve({ dispose: lateDispose } as unknown as HttpCentralClient)
  await accountStart
  await vi.waitFor(() => expect(lateDispose).toHaveBeenCalledOnce())
  await core.dispose()
  ipc.dispose()
})

test("partial resolve with unit.replace builds only the requested dependency subgraph", async () => {
  const events: string[] = []
  const ipc = createDesktopIpc()
  const core = createDesktopCoreContainer({
    lifecycle: stubLifecycle, mainIpc: ipc.mainIpc,
    userData: "/unused", platform: "linux", auvPath: "/tmp/auv",
    keepAwakeNative: null,
    powerSaveBlocker: { start: () => { events.push("keepAwake:start"); return 1 }, stop: () => true },
    localAgentRuntime: stubRuntime(events),
  })
  const account = createDesktopAccountContainer({ core, userData: "/unused", platform: "linux" })
  await account.units.central.replace(() => ({ networkConfiguration: async () => ({ stunUrls: [] }) }) as unknown as HttpCentralClient)

  await account.resolve("networkDiagnostics")
  expect(events).toEqual([])
  expect(peek(core.container, desktopPreferencesCoreKey).kind).toBe("not-running")
  expect(peek(core.container, keepAwakeCoreKey).kind).toBe("not-running")
  expect(peek(account.container, exitPromptCoreKey).kind).toBe("not-running")

  await core.dispose()
  ipc.dispose()
})

test("external shutdown on the hosted daemon quits the desktop lifecycle without opening the exit prompt", async () => {
  const userData = await mkdtemp(join(tmpdir(), "deskfleet-ext-shutdown-"))
  roots.push(userData)
  await writeFile(join(userData, "onboarding.json"), JSON.stringify({ flow: "machine-control", step: "complete" }))

  const quit = vi.fn()
  const openDialog = vi.fn()
  const ipc = createDesktopIpc()
  const lifecycle: BackgroundLifecycle = { quitting: false, quit, restart() {}, setInstallingUpdate() {} }
  const { runDesktopShutdownCli } = await import("./shutdown-cli.ts")

  const core = createDesktopCoreContainer({
    lifecycle,
    mainIpc: ipc.mainIpc,
    userData,
    platform: "darwin",
    auvPath: "/tmp/auv",
    powerSaveBlocker: { start: () => 1, stop: () => true },
  })
  const account = createDesktopAccountContainer({
    core,
    userData,
    platform: "darwin",
    exitPrompt: { openDialog },
  })
  await account.units.central.replace(() => ({
    status: async () => ({ serverUrl: "https://fleet.example", siteAdmin: false }),
    onEvent: () => () => {},
    dispose: async () => {},
  }) as unknown as HttpCentralClient)

  try {
    await core.start()
    await account.start()

    const exitCode = await runDesktopShutdownCli(["--user-data-dir", userData, "--auto-continue", "--wait", "--timeout", "10000"])
    expect(exitCode).toBe(0)
    await vi.waitFor(() => expect(quit).toHaveBeenCalledOnce())
    expect(openDialog).not.toHaveBeenCalled()
  } finally {
    await core.stop()
    await core.dispose()
    ipc.dispose()
  }
})
