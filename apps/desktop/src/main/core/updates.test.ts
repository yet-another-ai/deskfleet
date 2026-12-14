import { createContext } from "@moeru/eventa"
import { afterEach, beforeEach, expect, test, vi } from "vitest"
import type { UpdateState } from "@deskfleet/client/updates"
import type { BackgroundLifecycle } from "./lifecycle.ts"
import type { MainIpcContext } from "./ipc.ts"
import type { UpdateController } from "./update-controller.ts"
import { createDesktopRendererClient } from "../../renderer/src/desktop-api.ts"

const { app, loadUpdater, createDriver, createAppImageUpdater, appImageUpdater, driver, isNetworkMetered } = vi.hoisted(() => ({
  app: { isPackaged: false, getVersion: () => "0.1.0", getPath: vi.fn(() => "/Applications/DeskFleet.app/Contents/MacOS/deskfleet") },
  loadUpdater: vi.fn(), createDriver: vi.fn(), createAppImageUpdater: vi.fn(), appImageUpdater: { on: vi.fn() },
  driver: { check: vi.fn(), download: vi.fn(), install: vi.fn(), close: vi.fn() },
  isNetworkMetered: vi.fn(),
}))
vi.mock("electron", () => ({ app, ipcMain: {} }))
vi.mock("electron-updater", () => { loadUpdater(); return { default: { autoUpdater: {} } } })
vi.mock("./electron-update-driver.ts", () => ({ electronUpdateDriver: createDriver }))
vi.mock("@deskfleet/native", () => ({ isNetworkMetered }))
vi.mock("./appimage-updater.ts", () => ({ RestartingAppImageUpdater: class { constructor() { createAppImageUpdater(); return appImageUpdater } } }))
import { createContainer, peek, provide, start, stop, type Container } from "injeca"
import { desktopLifecycleSystemKey } from "../sdk/system/index.ts"
import { mainIpcCoreKey, updatesCoreKey } from "./keys.ts"
import { provideUpdates, publishUpdateState, resolveDesktopInstallSource } from "./updates.ts"

const bridge = { platform: "linux" as const, locale: "en-US" as const, includeCentral: false, send() {}, on: () => () => {} }
const controllers: UpdateController[] = []
const containers: Container[] = []
const originalPlatform = process.platform
beforeEach(() => {
  vi.clearAllMocks()
  app.isPackaged = false
  app.getPath.mockReturnValue("/Applications/DeskFleet.app/Contents/MacOS/deskfleet")
  createDriver.mockReturnValue(driver)
  driver.check.mockResolvedValue("0.2.0")
  driver.download.mockResolvedValue(undefined)
  driver.install.mockReset()
  isNetworkMetered.mockReset().mockResolvedValue(false)
})
afterEach(async () => {
  await Promise.all(containers.splice(0).map(c => stop(c)))
  for (const controller of controllers.splice(0)) controller.close()
  Object.defineProperty(process, "platform", { value: originalPlatform })
  vi.unstubAllEnvs()
})

const makeCtx = () => {
  const ctx = createContext() as unknown as MainIpcContext
  const api = createDesktopRendererClient(bridge, () => {}, { main: ctx, window: ctx }).api.updates!
  return { ctx, api }
}
const lifecycle = (): BackgroundLifecycle => ({ quitting: false, quit: vi.fn(), restart: vi.fn(), setInstallingUpdate: vi.fn() })

async function startUpdates(bg: BackgroundLifecycle, beforeInstall: () => Promise<void>, onStateChange: ((state: UpdateState) => void) | undefined, ctx: MainIpcContext): Promise<UpdateController> {
  const container = createContainer()
  provide(container, mainIpcCoreKey, () => ctx); provide(container, desktopLifecycleSystemKey, () => bg)
  provideUpdates(container, { beforeInstall, onStateChange })
  await start(container); containers.push(container)
  const unit = peek(container, updatesCoreKey)
  if (unit.kind !== "resolved") throw new Error("updatesCoreKey was not resolved")
  return unit.value.controller
}

async function setupIpc() {
  const { ctx, api } = makeCtx()
  const controller = { get: vi.fn((): UpdateState => ({ status: "available", version: "0.2.0" })), check: vi.fn().mockResolvedValue(undefined), install: vi.fn().mockResolvedValue(undefined) }
  const container = createContainer()
  provide(container, mainIpcCoreKey, () => ctx); provideUpdates(container, { controller: controller as unknown as UpdateController })
  await start(container); containers.push(container)
  return { controller, api, ctx }
}

test("development installs disabled IPC without importing or creating the updater", async () => {
  expect(resolveDesktopInstallSource()).toBe("development")
  const { ctx, api } = makeCtx()
  const controller = await startUpdates(lifecycle(), vi.fn(), undefined, ctx)
  controllers.push(controller)
  expect(controller.get()).toEqual({ status: "disabled", currentVersion: "0.1.0" })
  await expect(api.get()).resolves.toEqual({ status: "disabled", currentVersion: "0.1.0" })
  expect(loadUpdater).not.toHaveBeenCalled()
  expect(createDriver).not.toHaveBeenCalled()
})

test("extracted Linux bundles are disabled while AppImage installs can update", async () => {
  app.isPackaged = true
  Object.defineProperty(process, "platform", { value: "linux" })
  vi.stubEnv("APPIMAGE", "")
  expect(resolveDesktopInstallSource()).toBe("package_manager")
  const extracted = await startUpdates(lifecycle(), vi.fn(), undefined, makeCtx().ctx)
  controllers.push(extracted)
  expect(extracted.get()).toEqual({ status: "disabled", currentVersion: "0.1.0" })
  expect(createDriver).not.toHaveBeenCalled()
  vi.stubEnv("APPIMAGE", "/opt/deskfleet.AppImage")
  expect(resolveDesktopInstallSource()).toBe("desktop_installer")
  const appImage = await startUpdates(lifecycle(), vi.fn(), undefined, makeCtx().ctx)
  controllers.push(appImage)
  expect(appImage.get()).toEqual({ status: "idle", currentVersion: "0.1.0", installOnQuit: true })
  expect(createDriver).toHaveBeenCalledOnce()
  expect(createAppImageUpdater).toHaveBeenCalledOnce()
  expect(createDriver).toHaveBeenCalledWith(appImageUpdater)
})

test("Nix-managed macOS installs are disabled while ordinary app installs update", async () => {
  app.isPackaged = true
  Object.defineProperty(process, "platform", { value: "darwin" })
  for (const executable of [
    "/nix/store/abc-deskfleet/Applications/DeskFleet.app/Contents/MacOS/deskfleet",
    "/Applications/Nix Apps/DeskFleet.app/Contents/MacOS/deskfleet",
  ]) {
    app.getPath.mockReturnValue(executable)
    expect(resolveDesktopInstallSource()).toBe("package_manager")
    const controller = await startUpdates(lifecycle(), vi.fn(), undefined, makeCtx().ctx)
    controllers.push(controller)
    expect(controller.get()).toEqual({ status: "disabled", currentVersion: "0.1.0" })
  }
  expect(createDriver).not.toHaveBeenCalled()
  app.getPath.mockReturnValue("/Applications/DeskFleet.app/Contents/MacOS/deskfleet")
  expect(resolveDesktopInstallSource()).toBe("desktop_installer")
  const controller = await startUpdates(lifecycle(), vi.fn(), undefined, makeCtx().ctx)
  controllers.push(controller)
  expect(controller.get()).toEqual({ status: "idle", currentVersion: "0.1.0", installOnQuit: true })
  expect(createDriver).toHaveBeenCalledOnce()
  expect(createAppImageUpdater).not.toHaveBeenCalled()
})

test.each([false, true])("installed updater respects native metered cost (%s)", async metered => {
  let finishCost!: (metered: boolean) => void
  isNetworkMetered.mockReturnValueOnce(new Promise<boolean>(resolve => { finishCost = resolve }))
  app.isPackaged = true
  Object.defineProperty(process, "platform", { value: "win32" })
  const { ctx, api } = makeCtx()
  const controller = await startUpdates(lifecycle(), vi.fn().mockResolvedValue(undefined), undefined, ctx)
  controllers.push(controller)

  await controller.check()
  expect(isNetworkMetered).toHaveBeenCalledOnce()
  expect(controller.get()).toMatchObject({ status: "available", version: "0.2.0" })
  expect(driver.download).not.toHaveBeenCalled()

  const settled = new Promise<void>(resolve => {
    api.onChanged(state => { if (state.status === (metered ? "available" : "downloaded")) resolve() })
  })
  finishCost(metered)
  await settled
  expect(driver.download).toHaveBeenCalledTimes(metered ? 0 : 1)
  expect(driver.install).not.toHaveBeenCalled()

  await controller.install()
  expect(driver.download).toHaveBeenCalledOnce()
  expect(driver.install).toHaveBeenCalledOnce()
})

test("update IPC forwards get, install, check, and controller errors", async () => {
  const { api, controller } = await setupIpc()
  await expect(api.get()).resolves.toEqual({ status: "available", version: "0.2.0" })
  await expect(api.install()).resolves.toBeUndefined()
  expect(controller.install).toHaveBeenCalledOnce()

  await expect(api.check()).resolves.toEqual({ status: "available", version: "0.2.0" })
  expect(controller.check).toHaveBeenCalledOnce()
  expect(controller.install).toHaveBeenCalledOnce()

  controller.get.mockImplementationOnce(() => { throw new Error("Unavailable") })
  await expect(api.get()).rejects.toThrow("Unavailable")
  controller.install.mockRejectedValueOnce(new Error("Shutdown failed"))
  await expect(api.install()).rejects.toThrow("Shutdown failed")
  controller.check.mockRejectedValueOnce(new Error("Offline"))
  await expect(api.check()).rejects.toThrow("Offline")
  controller.check.mockRejectedValueOnce(new Error("618 \n\"method: GET url: https://release-assets.githubusercontent.com/asset/latest.yml?sig=secret&jwt=token\"\nHeaders: {\"server\":\"Varnish\"}"))
  await expect(api.check()).rejects.toThrow("Update server returned HTTP 618")
})

test("state broadcasts reach subscribed renderers and stop after unsubscribe", () => {
  const { ctx, api } = makeCtx()
  const listener = vi.fn()
  const stop = api.onChanged(listener)
  const state: UpdateState = { status: "downloading", version: "0.2.0", percent: 42 }
  publishUpdateState(state, ctx)
  expect(listener).toHaveBeenCalledExactlyOnceWith(state)
  stop()
  listener.mockClear()
  publishUpdateState(state, ctx)
  expect(listener).not.toHaveBeenCalled()
})

test.each(["event", "throw"])("installer failure via %s restores tray quit behavior", async failure => {
  app.isPackaged = true
  Object.defineProperty(process, "platform", { value: "win32" })
  const background = lifecycle()
  const beforeInstall = vi.fn().mockResolvedValue(undefined)
  const controller = await startUpdates(background, beforeInstall, undefined, makeCtx().ctx)
  controllers.push(controller)
  await controller.check()
  if (failure === "throw") driver.install.mockImplementationOnce(() => { throw new Error("Cannot launch installer") })
  const install = controller.install()
  if (failure === "throw") await expect(install).rejects.toThrow("Cannot launch installer")
  else {
    await install
    driver.install.mock.calls[0]![0](new Error("Cannot launch installer"))
  }
  expect(beforeInstall).toHaveBeenCalledOnce()
  expect(background.setInstallingUpdate).toHaveBeenNthCalledWith(1, true)
  expect(background.setInstallingUpdate).toHaveBeenNthCalledWith(2, false)
  expect(background.quit).not.toHaveBeenCalled()
  expect(controller.get()).toMatchObject({ status: "error", error: "Cannot launch installer" })
})

test("failed service shutdown never arms updater quit or launches the installer", async () => {
  app.isPackaged = true
  Object.defineProperty(process, "platform", { value: "darwin" })
  const background = lifecycle()
  const controller = await startUpdates(background, vi.fn().mockRejectedValue(new Error("Daemon still running")), undefined, makeCtx().ctx)
  controllers.push(controller)
  await controller.check()
  await expect(controller.install()).rejects.toThrow("Daemon still running")
  expect(background.setInstallingUpdate).not.toHaveBeenCalled()
  expect(driver.install).not.toHaveBeenCalled()
})
